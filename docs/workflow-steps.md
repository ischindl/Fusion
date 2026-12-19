# Workflow Steps

[← Docs index](./README.md)

Workflow steps are reusable quality gates that run around task completion.

## Plan premises and overlap briefing

Every planned implementation declares a short `## Plan Premises` section of atomic file/text facts. Plan Review rejects absent, malformed, or non-verifiable facts. Before a planning/hold card first enters WIP — fast-mode cards included — the release authority evaluates those facts against the card's own committed tree: its worktree HEAD once the engine proves that directory is a linked worktree owned by that card, otherwise its branch tip, otherwise its declared or resolved integration base. The shared project checkout is never a fact source — it belongs to no card and is routinely detached or parked on someone else's branch — and an uncommitted edit is not evidence. Refusals escalate: the first identical refusal holds the card with no status change, the second requests the existing planning loop with the exact refusal detail fed into the replan prompt, and the third parks the card `failed` for operator review; only a manual Retry or Reset (or a genuinely revised premise set, which starts a new episode) releases that park. An unavailable read stays retryable and fail-closed.

<!-- FNXC:PlanPremiseAuthoring 2026-11-25-19:00 (RUFU-894): two documents state this contract's authoring half — which copy of the section the gates read, and what the section body admits. -->
**Which copy of the section the gates read, and what its body admits (RUFU-894).** A generated plan repeats the operator's request verbatim inside `<!-- fusion-original-description:start -->` … `:end -->`, and `## Plan Premises` is one of the sections such a document can contain. When an operator pastes a plan-like request, that copy sits ABOVE the section the planner authored, and reading the first match refuses the card on text it cannot edit: measured on RUFU-679, the quoted block's malformed bullets refused the card forever while its own four valid bullets sat unread below. Every premise reader therefore masks the verbatim region first — the authored section is the only one parsed, and line numbers a refusal names still match the file because masking blanks bytes instead of deleting them. An authored plan's own section is never masked, so a spec that quotes a `Plan Premises` block in its own body is still fully checked. The section body admits exactly one shape, stated by one shared sentence every authoring surface and both refusal channels interpolate: the section body holds nothing but `- {"kind":...}` bullets - no sentence, no note, no HTML comment; prose about the premises belongs in the paragraph BEFORE the heading. That shape is now refused where the bytes are written — `fn_task_prompt_write` rejects it as `invalid-plan-premises`, beside the parse refusals it already made, and only the planner's writer publishes a `PROMPT.md`, so no bypass is introduced — instead of waiting for the release door to discover it on the card's first release attempt. There is no second publisher to route around: the refusal sits on the one store seam every full-spec write crosses (`updateTask({ prompt })` calls `assertPromptDocumentPublishable` before the row commit and before `PROMPT.md` is touched, so a refusal leaves both untouched), and `fn_task_prompt_write` — the only sanctioned publisher — maps it to `invalid-plan-premises` with the offending line. The release door stays the backstop for a spec that predates the rule.

A premise refusal also names its own class now (RUFU-727's rule, applied to the last place it was not applied): a contract violation in the authored section publishes `plan-premise-invalid` with the `invalid-contract` class named in the message, while `source-changed` is reserved for the verbatim source genuinely moving between two evaluations of one pass. The mechanism being removed was one sentinel serving two facts: `publishPremiseReplan` returned `{ outcome: "unavailable", detail: "Plan premise check lost its source-column race" }` as the value for every arm that wrote nothing, so an `invalid-contract` refusal arriving on a drifted arm was reported back to the door as that race, reached the card's History as a lost race, and went on the wire `retryable: true` — an instruction to attempt again a defect that is byte-identical until the plan changes. The publisher now returns a discriminated result, so a contract refusal answers with its own class and only a re-evaluation that genuinely disagrees with the door answers `source-changed`.

A premise falsified by ANOTHER card's proven delivery is a third classification (RUFU-975): the release door refuses it with `plan-premise-foreign-delivery`, charges the plan ladder nothing — no hold, no replan, no terminal park, no status or error write — and announces itself once through a History sentence naming the consuming card(s). The remedy it states is the only one this class has: amend the card's Plan Premises, or re-scope the card, to match the delivered fact. Only a flip whose owner is proven by the engine's shipped attribution rules (trailer or confirmed subject anchor) qualifies; an unattributed or unprovable flip stays ordinary drift and the ladder still walks it, and a mixed set containing genuine drift stays drift.

<!-- FNXC:PlanPremiseAuthoring 2026-11-18-08:03 (RUFU-727): RUFU-698 authored a text-absent premise over the same path its File Scope rewrote, so its own delivery falsified it and the card walked the stale-plan ladder. The deterministic gate below is why that shape cannot reach execution again. -->
A premise that contradicts the plan's own File Scope is refused before execution, by a deterministic check, not by a reviewer (RUFU-727). `## Plan Premises` states facts the implementation relies on **staying** true, so a `file-absent` premise — or a `text-absent` literal — on a path the same card declares it will write describes the tree *before* the work, not after it: running the plan is what falsifies it. The Plan Review node runs `detectSelfConsumingPremises({ promptContent })` over the authoritative `PROMPT.md` beside the other deterministic gate, and a finding returns `REVISE` with no reviewer-agent call and no unit of the review-revision budget charged, because the plan-replan loop can act on a verdict that needs no judgment. The write scope is the same classified, effective scope the release door compares against (`extractEffectiveWriteScopeFromPrompt`), with new-artifact declaration lines counted as declarations that the card creates the path — a declaration counts when its marker parenthetical, anchored to the path token, carries the whole token `new` in one comma/pipe-separated field (the shared grammar in `packages/core/src/planner/artifact-marker-grammar.ts`, so `(new)`, `(new | modified)`, and qualified forms like `(new, gitignored ...)` all harvest; RUFU-1057) — and separators canonicalized the way `spec-lock.ts` does, so every classifier exclusion — read-only context, Fusion metadata, generated lockfiles, conditional changesets, fenced code — holds here too. The rule errs toward not refusing: `text-present` and `file-exists` on a self-edited path stay legal because no string comparison can know whether a quoted fact survives the edit, and unreadable premises yield no findings rather than a refusal. The fragile presence shape is still named in the diagnostic, and the Plan Reviewer is told to REVISE it — quoting a literal from source the plan's own steps rewrite is how a card finishes its work into a stale-plan refusal.

<!-- FNXC:PlanPremiseHonesty 2026-11-24-23:50 (RUFU-792): RUFU-790 and RUFU-791 both ended with an unmeasured verification baseline and no sanctioned way to say so, which left Plan Review guessing whether the lane was limited or the planner was careless. The paragraph below is the reviewer's half of that answer. -->

An **unverified verification baseline** is declared, not hidden. The planning lane refuses `bash` and `fn_run_verification` by design, so it cannot measure the commands it writes into a plan; a step or acceptance criterion whose result it did not measure therefore carries the literal line `Verification baseline: unverified (planning lane, read-only boundary)` and still names each concrete command and the observable result it must produce. For the reviewer that declaration is **not** a finding — it is honest documentation of an environment limit, and refusing it would teach the planner to omit the line rather than to measure more. `REVISE` still applies in exactly three cases around it: the plan **asserts measured results it cannot substantiate** (it claims a suite passed or an output exists without ever having run it, with or without the marker); the plan **omits that marker while its steps depend on an unmeasured result**, because an unlabelled assumption is indistinguishable from a measured fact; or the plan substitutes vagueness for a baseline, **without concrete commands and expected results**. The same constant is what the planner is told to write and what the reviewer reads (`UNVERIFIED_VERIFICATION_BASELINE_MARKER` in `packages/core/src/agents/planning-review-policy.ts`), so neither side can paraphrase the promise out of existence; `packages/core/src/__tests__/planning-boundary-honesty.test.ts` pins it.
A premise that the card's own delivery destroyed is a different outcome and must not be treated as a stale plan. `premise-invalidated-by-delivery` names the commits that consumed the assumed fact, records them once in History and in the card's `premise-invalidated` task document, and releases the card normally: it stays promotable to review and is never sent back for re-implementation, because re-planning delivered work duplicates the delivery and deleting delivered content to make an old assumption true again re-does the card. When the falsifying commit belongs to upstream history instead — including a landed commit that names a different card or none — the outcome remains `stale` and escalates as above. A card whose own delivery has already merged is still credited for it: with its branch deleted, the commit's `Fusion-Task-Id` trailer is what proves the falsification was the card's own work. A premise set holding both classes stays `stale` and names both, so the re-plan it triggers cannot silently re-implement the premise that is already shipped.

<!--
FNXC:PlanPremiseDisposition 2026-11-18-06:43 (RUFU-727 Step 7):
Recorded recovery decision, measured on RUFU-698 (branch deleted, premises consumed by its own landed
commit) and RUFU-1040 (delivered branch still attached). The rule that had to be written down is which
surface re-bases a premise and what `retryable` is allowed to promise.
-->
**Recovery and re-basing — no waiver surface exists.** When a card's own delivery consumed the facts its plan assumed, recovery needs no new surface, because two authorities already own the two halves. The release door treats the delivery verdict as release-equivalent evidence: it records it once in History and in the `premise-invalidated` document and releases. For a card the escalation ladder had already parked, the existing operator Retry or Reset is the door — `buildManualRetryResetPatch` clears the `sourceMetadata.planPremiseRejection` episode at key level, exactly as [architecture.md](architecture.md) promises, so the park stops being sticky while unrelated provenance keys survive, and the next attempt re-evaluates with corrected attribution and releases. Re-basing a premise therefore means amending the **plan** — through normal planning (the ladder's own replan rung) or an explicit human decision — never editing delivered code to make an old assumption true again, and never an auto-approved gate: a premise refusal is a claim about the plan, so only a change to the plan or a human decision may answer it. That is also why no force or waiver parameter exists on any premise surface (FN-245).

`retryable` on a refusal is a promise, not a courtesy: it says the next attempt can measure something different. A re-derivable condition keeps it — `plan-premise-unavailable` (git could not answer) and `source-changed` (the tree moved between two evaluations of one pass, which is the only honest meaning of that code). A deterministic refusal loses it: `plan-premise-stale`, `plan-premise-invalid`, `plan-premise-exhausted`, `plan-premise-foreign-delivery` and the premise-consumed deferral stay constant until the plan or the delivery changes, so publishing them as retryable instructs the operator to repeat an action that cannot help. A refusal's code, message key and retry flag all come from the authority that actually refused; a premise-class refusal never borrows the unplanned-planning copy.

File-scope overlap serialization remains independent. After a predecessor lands, Fusion still proves checkout freshness and injects a factual overlap briefing into the resumed execution context, but it does not dispatch a synthetic reviewer or targeted plan-repair model. The plan-premise release gate is the only stale-plan admission authority.

<!-- FNXC:WorkflowAdmission 2026-09-13-06:53: A failed admission must remain a visible wait, including when a template uses a private context. -->
Storage or targeted-repair dispatch errors retain the pending overlap decision and suspend admission instead of consuming implementation-node exception retries. The suspended continuation and owned execution fences become held with their leases cleared. Hold reasons survive direct, foreach, and loop execution; a recorded REVISE still requires a repaired plan and fresh approval before normal work resumes.

## Workflow overview

<!--
FNXC:Docs 2026-06-16-23:25:
Public docs need one concise workflow overview that names the shipped built-ins, explains per-task selection, and points authors to the visual editor while leaving low-level runtime details in this canonical workflow document.

FNXC:Docs 2026-06-20-08:47:
The built-in catalog now includes a business lead-generation workflow with custom columns, custom lead fields, and inline per-stage prompts, so the public inventory must show it beside coding workflows instead of implying all selectable built-ins are engineering-only.

FNXC:WorkflowRouting 2026-06-21-04:25:
Triage and planning agents must preserve the project default workflow unless the user explicitly requests a different workflow. No-commit markers describe expected artifact behavior only; they no longer imply automatic Quick fix workflow selection.

FNXC:WorkflowRouting 2026-06-22-12:00:
Agents may select or change a workflow only when the user explicitly requested that workflow or the agent created that specific task. Executor agents must not reroute the task they are executing unless the user asked, but they may set workflows on follow-up tasks they create.

FNXC:Docs 2026-06-21-12:00:
FN-6906 makes non-coding built-in prompts artifact-oriented: marketing drafts, lead enrichment/outreach, and design previews are persisted with fn_task_document_write, while fn_artifact_register remains conditional until the artifact tool is available.

FNXC:WorkflowRuntime 2026-06-28-08:10:
Selectable built-in workflows must share the canonical dispatch traits: their held work enters through a capacity-released `todo`/backlog column and moves to the first WIP execution column via the hold/release sweep, so non-default built-ins do not need a separate dispatcher.
-->

Fusion workflows define the task lifecycle policy that moves work from an idea to delivery. The default coding path is **Plan/Triage → Execute → graph-native optional gates → Review → Merge**, but that path is now represented as a workflow selection rather than only as fixed engine behavior. `builtin:coding` remains the catalog default; when project enablement excludes it, unselected/new work and dashboard defaults use the first enabled normal built-in in catalog order. An explicitly selected existing built-in remains resolvable even when it is disabled for new selection, while an explicit missing/corrupt custom workflow fails closed instead of silently falling back.

### Merge phases are not workflow gates

<!--
FNXC:MergeProgressRead 2026-12-05-13:16 (RUFU-1341):
The dashboard now renders merge *phases* (clean room, dependency sync, AI review, tip rebuild, ref
advance, landing, cleanup) with durations, and the words look like gate names. They name different things
with different authorities, and an operator reading a green phase as an approval is the confusion this
section exists to prevent.
-->

A **workflow gate** is a required pre-merge step whose approved row is what opens the merge door
(`resolveRequiredPreMergeStepIds`, `getTaskMergeBlocker`). A **merge phase** is one of the
`run_audit_events` rows the merge lane already writes, projected by `GET /api/tasks/:id/merge-progress`
into the Merge progress panel and the lane indicator. The two never substitute for each other:

- A phase is a projection of rows that already exist. It writes nothing, gates nothing, and can neither
  approve nor block a card.
- A phase reaching `AI review` or `Landed` says nothing about whether Code Review approved. Only a gate
  row with an approving verdict (or an audited operator waiver) does, and a card can display a long,
  healthy-looking phase history while its required gate is still `pending` or `REVISE`.
- Conversely the gate list cannot tell an operator *where in the merge* a card is or that a tip rebuild
  threw away an in-flight review — which is the only thing the phase projection claims.

See *Merge progress on a card that is merging* in the dashboard guide for the phase vocabulary and the
exact definition of "the tip moved".

### The merge journal's success line is a delivery claim (RUFU-1219)

<!--
FNXC:MergeJournalProof 2026-12-08-08:14 (RUFU-1219):
Measured 2026-11-25 (RUFU-981): the runtime journal printed "Manual-merge merged" for a pass that
landed zero commits while the card row read status=failed and the empty-land guard had recorded its
refusal. The single shared emit site in ProjectEngine.drainMergeQueue now gates the success word on
a landing proof; this note states the contract so the journal, the card history, and the audit row
cannot disagree again.
-->

The runtime journal lines ``Manual-merge merged: <taskId>`` / ``Auto-merge merged: <taskId>`` are a
delivery claim: the word "merged" is emitted only when a landing proof exists — a recorded
`mergeDetails.commitSha` on the task row, or the merge result's own non-empty `commitSha`. Every
other result shape writes an honest line and takes no success side effects:

| Result shape | Journal line | Success side effects |
|---|---|---|
| `merged: true` + landing proof | `-merge merged: <taskId>` (unchanged wording) | retry reset + branch-group promotion |
| `merged: true`, no proof anywhere | `-merge completed without recorded landing proof for <taskId>` | unchanged (the journal lie is the defect, not a re-audit of finalized landings) |
| `merged: false`, `noOp: false` (guard refusal) | `-merge refused for <taskId>: <reason>` naming the refusing guard | none — retries untouched, no promotion |
| `deliveryUnproven` set (even with `noOp: true`) | `-merge held for <taskId>` | none |
| `merged: false`, `noOp: true` (proven zero-land) | `-merge no-op for <taskId>: <reason>` | unchanged — a verified no-op is delivery evidence (RUFU-274) |

All three trigger surfaces (auto-merge sweep via `enqueueMerge`, operator manual merge via `onMerge`,
and the graph-lane merge requester) funnel into the same pump and the same emit site, so the gate
covers every surface. The PR-merge line (`-merge PR merged`) is deliberately outside this contract:
its verdict comes from the injected PR processor, not from the `MergeResult` fields gated here.

### Selecting workflows

<!--
FNXC:DisabledBuiltinWorkflows 2026-08-19-00:18:
Project Settings treats an unset `enabledBuiltinWorkflowIds` as all normal built-ins enabled and requires every explicit list to retain at least one valid, available built-in. Disabled built-ins stay in management/direct-resolution paths only; they are omitted from new-task and board/header/list/Planning/Missions/Graph pickers.
-->
Operators can select workflows in the dashboard wherever the task or board workflow selector is shown. Agents and automation can discover, author, tune, and assign them with the workflow tools:

- `fn_workflow_list` / `fn_workflow_get` — list built-in and custom workflow definitions and inspect a definition's IR before editing.
- `fn_workflow_validate` — dry-run validate a workflow IR by existing workflow id or inline graph object without creating, updating, deleting, emitting workflow events, or mutating any workflow. It runs the same `parseWorkflowIr`, column trait, code-node compile, and column-agent binding checks used by create/update and returns typed validation errors for malformed graphs.
- `fn_trait_list` — list the column trait vocabulary needed when authoring workflow IR columns.
- `fn_workflow_create` / `fn_workflow_update` / `fn_workflow_delete` — create, edit, or delete custom workflow definitions. Built-in workflow definitions are protected, malformed IRs are rejected by the central validator, and prompt-injectable lanes strip approval-bypass flags before saving.
- `fn_workflow_settings` — read or write typed per-project values for a workflow's declared settings; invalid values reject atomically without partial persistence.
- `fn_workflow_select` — assign a workflow to the current or named task.
- `workflow_id` on `fn_task_create` / delegation tools — create a task with a workflow already selected.

Agent-initiated workflow assignment is intentionally narrow: an agent may select or change a task's workflow only when the user explicitly requested that workflow, or when the agent created that task itself (for example by passing `workflow_id` to `fn_task_create` / delegation tools). Executors should not call `fn_workflow_select` to reroute the task they are currently executing unless that task's instructions or a user steering comment explicitly asks for the workflow change. Lanes without an ambient task, such as dashboard chat, planning, and published/pi extension calls made outside a task, must pass an explicit `task_id` to `fn_workflow_select`; task-bound executor lanes may default to the current task.

Decision-only or investigation tasks can also declare `noCommitsExpected` / `**No commits expected:** true`; that marker does not change workflow selection by itself. Tasks without an explicit workflow request or creator-owned workflow selection stay on the project default (`builtin:coding`).

### Built-in workflow catalog

| Workflow | ID | Notes |
|---|---|---|
| Coding | `builtin:coding` | Default Stepwise-based coding lifecycle: plan steps, execute them one at a time, then run the optional final Code Review gate and merge. |
| Legacy coding | `builtin:legacy-coding` | Original monolithic coding lifecycle for tasks that should not use graph-owned step execution. |
| Quick fix | `builtin:quick-fix` | Short explicitly selected path for trivial or decision work; omits the standard review stage. No-commit markers do not route tasks here automatically. |
| Review-heavy | `builtin:review-heavy` | Standard execute/review/merge path with an additional gated security review. |
| Marketing | `builtin:marketing` | Content pipeline with custom Ideation, Backlog, Drafting, Editorial review, and Published columns plus structured marketing brief/draft/editorial prompts; drafts are persisted as task documents for review while the workflow reuses standard lifecycle traits and merge primitives. |
| Compound engineering | `builtin:compound-engineering` | Plugin-gated CE workflow that invokes `/ce-plan`, optional advisory `ce-doc-review` (markdown autofix; HTML DOM-safe mutation with report-only fallback), `/ce-work`, merge-blocking `/ce-code-review`, CE PR/feedback skills, Fusion merge, and learnings capture. |
| Coding (Ideas) | `builtin:coding-ideas` | Manual-intake coding lifecycle. Shipped graph revisions keep this stable ID rather than publishing successor IDs. |
| Coding (per-step review) | `builtin:stepwise-coding` | Graph-executor workflow with default-on Plan Review before execution, per-step parse/execute/review/rework, and an optional final Code Review gate. |
| Design | `builtin:design` | UI-heavy work path that implements, persists a user-facing design preview task document, runs a gated design/UX review, then performs the standard review and merge. |
| PR lifecycle | `builtin:pr-workflow` | Reusable PR lifecycle graph fragment (create PR → await review → respond → gate → merge); it is a fragment, not directly selectable as a task workflow. |
| Lead generation | `builtin:lead-generation` | Selectable business workflow for sourcing, qualifying, enriching, and contacting leads with custom lead fields, stage columns, and reviewable enrichment/outreach task documents; requires the workflow graph executor for custom board columns. |

Every selectable built-in workflow uses a capacity-released hold column (`todo` or a workflow-specific backlog) for queued work and a WIP execution column for active work, so the hold/release sweep performs the normal `todo`/backlog → in-progress dispatch across the catalog.

#### Content-binding review proof

A pre-merge review binds source content when its step id is `code-review` **or** its result declares `reviewKind: "code"`. This is the same identity-or-kind rule used by merge admission. A workflow author who reuses the `code-review` node id inherits this contract even when the node does not declare `reviewKind`.

Every singular content-binding approval must record a `reviewInputFingerprint`. Fusion refuses to dispatch the review when it cannot prove that input, records a recoverable failed step instead, and prevents any proofless approval from being persisted or honored. An audited human bypass—identified by a non-empty operator actor plus a recorded timestamp and reason—waives content binding for the specific skipped step. The automated `fast-mode` bypass never does; it retains the existing fail-closed merge refusal.

Workspace Code Review is excluded from both the singular pre-dispatch proof requirement and the human-waiver shortcut. Workspace approval is bound through confirmed per-repository review evidence instead of one scalar fingerprint, and merge admission continues to validate that evidence repository by repository.

**What the proof measures (RUFU-521).** A singular card's review identity is its own branch's delivery, so both halves of the measurement are branch-correct: the target is `task.branch` resolved to a commit, and the base is proven relative to that same tip. The diff itself is a **two-dot** `git diff --binary <base>..<target>` — a tree-to-tree comparison, not a commit-range log — which is exactly why the base cannot be inherited from the checkout: a base newer than the branch tip renders every integration-only commit the branch does not carry as *deletions* of other people's work and corrupts the digest. The recorded `baseCommitSha` is therefore used only when it is an ancestor of the branch tip; otherwise the base is recomputed with the same descendant-of-two-merge-bases rule that `captureBaseCommitSha` uses, anchored on the tip.

The card is measured on both candidate refs, and the `empty-review-input:v1` sentinel is emitted only when **both** legs report no content on their own correctly-based diff: the branch leg first, then the `HEAD` leg. That makes the sentinel a verified statement about the HEAD ↔ `task.branch` relation instead of an artifact of wherever the checkout happened to be parked, and it preserves the overlap-resume case where the branch still sits at its base while the checkout carries the work. A card with no `task.branch` keeps the historical `HEAD` path verbatim.

**Fail-closed reasons.** A branch that resolves to no commit in the repository refuses under the named reason `branch-ref-unresolvable` — dispatch refuses to send a reviewer, and the merge door reports an `unavailable` descriptor. An unreadable base reports `no-diff-base`. Neither ever degrades into `empty`, because `empty` is a positive zero-delivery claim that a card carrying commits must not receive: `no-commits-finalize-guard` accepts the sentinel as zero-diff proof, so a false sentinel is a false "zero delivery" verdict at the finalize gate too.

<!--
FNXC:ReviewInputProofReason 2026-12-08-19:35 (RUFU-857):
The durable refusal record below is the answer to "why has this card been stuck for five weeks?" as DATA.
RUFU-281 measured the gap: the refusal reason reached only a composed log sentence, so the card's own row
could not answer which of the survivable refusals it carried.
-->

**The refusal keeps its reason on the row (RUFU-857).** When Fusion refuses to dispatch a content-binding review because the review input is unprovable, the step result keeps the failure-value marker `review-input-unprovable` AND the closed-enum `reviewInputProofReason` field — one of `no-diff-base`, `missing-worktree-or-base`, `branch-ref-unresolvable`, `git-diff-too-large`, `git-diff-failed`, or the catch-all `proof-probe-unavailable`. The field is declared in `@fusion/core` (`REVIEW_INPUT_PROOF_REASONS` / `parseReviewInputProofReason`), stamped by both refusal emit sites and both step-result writers, and an unregistered probe reason string can never reach a persisted row: it collapses to the catch-all member, never to the raw string. The field is write-only evidence — `getTaskMergeBlocker`, verdict parsing, recovery selection, and the complete-column gate never read it, so no gate decision changes. The composed diagnostic sentence and the synthesized "failed before producing a verdict" `output` are convenience copies: the log line is retention-capped (task activity log entries) and the `output` sentence is human prose that a later writer may rewrite. The enum field on the jsonb step-result row is the durable, queryable answer — one `select` against the card names the cause, mirrored into `task.json`, and labelled in plain language on the dashboard Workflow tab ("Failed — <reason>"). A row without the field (every historical row, every non-refused step) renders and behaves exactly as before; no schema migration is required.

**Fingerprint stability invariant.** For a card whose `HEAD` already equals the branch tip with a base that is an ancestor of it, the branch-targeted rule computes the same byte range the historical `HEAD` probe computed, so the sha256 — and every stored `reviewInputFingerprint`, including the rows the stale-content reroute compares at the merge door — stays valid across an upgrade. Only genuinely drifted cards change identity, which is the correction. Drift stays observable: when the branch tip and `HEAD` name different commits, the content-binding lanes write one History line naming both commits, without changing the proof or any lifecycle state.

**The base is frozen with the approval (RUFU-734).** A content-review row that recorded a `reviewInputFingerprint` also records the base that fingerprint was measured against, as `reviewInputBaseSha` (an optional field on the existing jsonb step-result row — no schema migration). The review dispatch, the recapture, and the merge door all resolve the base through one authority anchored on the configured integration branch, and the door measures the same head from the recorded base instead of re-deriving one at merge time, so one head can no longer carry two fingerprints and park the card behind the pre-merge approval rejection. A legacy row without the field carries unknown, never drift: it runs the historic derivation and the door never treats the absence as a disagreement. When the recorded base and the door's freshly resolved base disagree, the disagreement is emitted as one deduped `task:review-input-base-drift` run-audit row plus one History line — a platform defect signal with an owner, never a new human-facing blocker. See `docs/architecture.md` → Review-input base identity invariant.

### Current workflow behavior inventory

<!--
FNXC:WorkflowDocs 2026-06-30-09:00:
Workflow documentation needs a compact current-behavior inventory so future edits keep the canonical homes aligned instead of duplicating or reviving deleted workflow-step CRUD concepts.

FNXC:WorkflowIdentity 2026-09-14-19:11:
Built-in workflow revisions retain their original public identity. Migration 0079 converges the temporary Coding (Ideas) revision id, archives conflicting legacy workflow-owned records, resets obsolete workflow model-lane values, and preserves task history rather than redirecting catalog reads forever.
-->

Use this inventory as the documentation map for current workflow behavior:

| Topic | Current behavior | Canonical home |
|---|---|---|
| Built-in catalog and ids | The offered built-ins include Coding (Auto) (`builtin:coding`), Coding (Ideas) (`builtin:coding-ideas`), `builtin:legacy-coding`, `builtin:quick-fix`, `builtin:review-heavy`, `builtin:marketing`, `builtin:compound-engineering`, `builtin:stepwise-coding`, `builtin:design`, and `builtin:lead-generation`; `builtin:pr-workflow` is a reusable fragment, not a workflow offered for tasks. Built-in graph revisions keep their stable public id; `builtin:coding-ideas-v2` is migration input, not a catalog alias or selectable successor. | This page, [Built-in workflow catalog](#built-in-workflow-catalog); authoring summary in [Workflow Editor](./workflow-editor.md#built-in-vs-custom-workflows). |
| Runtime and fail-closed behavior | The graph runtime owns lifecycle routing. Unselected/default tasks resolve to `builtin:coding`; missing explicit custom selections fail closed as workflow-resolution failures, and corrupt or invalid resolved IR fails closed as `invalid-ir` instead of returning a legacy fallback. | This page, [Workflow graph integrity validation](#workflow-graph-integrity-validation) and [Workflow Graph Executor](#workflow-graph-executor). |
| Workflow IR validation | Save/import/AI design/tool writes and runtime materialization all use the central IR validator for node/edge integrity, column/field/setting uniqueness, optional-group references, and plugin extension keys. | This page, [Workflow graph integrity validation](#workflow-graph-integrity-validation); visual authoring in [Workflow Editor](./workflow-editor.md). |
| Optional groups and default-on gates | Quality gates are graph `optional-group` nodes keyed by node id in `enabledWorkflowSteps`; the runtime/display effective set is persisted ids plus `defaultOn` groups, so default-on gates still run and appear for in-progress tasks when a persisted selection array is empty. Edit-mode controls continue to show the persisted selection so operators can see exactly what the task stored. There is no workflow-step table, Settings manager, or CRUD form. | This page, [Workflow-declared optional steps](#workflow-declared-optional-steps-optional-group-nodes), [Default-On Behavior for New Tasks](#default-on-behavior-for-new-tasks), and [Authoring a Custom Quality Gate](#authoring-a-custom-quality-gate). |
| Explicit empty step dependencies | A heading annotation `(depends:)` or JSON step `"depends": []` means the step has no prerequisites. A Markdown `(depends: N)` value names the authored heading label `### Step N` in the same `PROMPT.md`, while JSON values remain 0-based storage indices; an absent dependency annotation/key still inherits the legacy previous-step dependency. Write the annotation immediately after the heading label (`### Step 2 (depends: 1): Verify`); the same token after the colon is read only as a legacy position. A `0` names the first step only in a plan whose headings number from `0`. | This page, [Parallel mode & the `(depends:)` annotation](#parallel-mode--the-depends-annotation). |
| Workflow settings values | Setting declarations live in workflow IR; values persist per `(workflowId, projectId)` and resolve as `stored value ?? declaration default`, with invalid/orphaned values dropped from effective settings. | [Settings Reference → Workflow Settings](./settings-reference.md#workflow-settings); editor UX in [Workflow Editor](./workflow-editor.md#settings-panel-definitions-and-values). |
| Built-in prompt overrides | Built-in topology stays read-only, but prompt/gate node text can be overridden per `(workflowId, nodeId, projectId)` and reset to shipped defaults. | This page, [Overriding built-in workflow prompts](#overriding-built-in-workflow-prompts); dashboard UX in [Dashboard Guide](./dashboard-guide.md#workflow-selection-and-editor). |
| Agent workflow tools | Agents can list/get/validate/create/update/delete workflows, inspect traits, read/write workflow settings, select workflows for explicit task contexts, and pass `workflow_id` when creating/delegating tasks. `fn_workflow_validate` is read-only and uses the same validator as create/update without persistence. Prompt-injectable lanes strip approval-bypass flags on workflow writes. | [Agents](./agents.md#interactive-cli-chat) and [CLI Reference](./cli-reference.md#published-agent-extension-workflow-tools). |
| Routing boundary | Agents may select/change a workflow only for explicit user requests or tasks they created; no-commit markers do not imply Quick fix or any other workflow. | This page, [Selecting workflows](#selecting-workflows); [Agents](./agents.md#interactive-cli-chat). |
| Dashboard board/list/graph selection | Board/List/Header/Graph share durable per-project workflow selection; stale saved ids fall back to a valid workflow. Board adds a dashboard-only **All workflows** aggregate and task workflow-name badges; Graph uses **All workflows** for the full active graph. | [Dashboard Guide → Board View](./dashboard-guide.md#board-view), [Graph View](./dashboard-guide.md#graph-view), and [Workflow Selection and Editor](./dashboard-guide.md#workflow-selection-and-editor). |
| Create/planning forwarding | Quick-create task creation, Planning Mode, and the New Task dialog forward the active real workflow id when creating tasks; **All workflows** quick-create chooses a real workflow intake/default column instead of saving a synthetic aggregate id. | [Dashboard Guide → Planning Mode](./dashboard-guide.md#planning-mode). |
| Manual-intake column parking | Dashboard create surfaces never send an explicit `column`; the store resolves the landing column from the selected or project-default workflow's intake column. Coding (Ideas), identified by the stable `builtin:coding-ideas` id, parks new cards in its `ideas` intake (`autoTriage: false`) until an operator promotes or starts them. Migration 0079 rewrites temporary `builtin:coding-ideas-v2` references to that canonical id. When canonical and temporary records conflict, it archives the superseded record instead of discarding auditability; obsolete workflow model-lane values are reset, while task rows, workflow results, logs, and other task history are preserved. Runtime catalog reads do not maintain a successor redirect. | [Dashboard Guide → Create/Planning Forwarding](./dashboard-guide.md#planning-mode). |

#### The planning node proves the specification before it claims one (RUFU-651)

The graph planning node no longer answers "pre-specified" blindly. Before it reports success it reads
the card's authoritative `PROMPT.md` through the injected artifact reader and applies one explicit
order: a read failure yields the typed `required-artifact-read-failed:PROMPT.md` value; absent or
whitespace-only content yields `required-artifact-missing:["PROMPT.md"]`; content that is still the
unplanned bootstrap or refinement seed — per the shared `isUnplannedSeedPrompt` predicate, with
trailing-whitespace/CRLF drift normalized — yields the same typed missing value, because non-empty is
not sufficient (a seed is non-empty by construction); only real specification content yields success
carrying `artifactKeys: ["PROMPT.md"]`. A run that cannot prove the artifact parks the card visibly
`failed` — the card's error and History name the artifact and the remedy, and one bounded
`task:required-artifact-missing` audit row records the ids/keys — with no column move, so the card
never reaches Done on a specification that was never written. The **Fast lane is exempt as its own
explicit branch** and keeps its exact existing success value (`pre-specified` with an empty
`artifactKeys`); the seed check is never routed through the badge projection. The same seed question
has one answer shared with the release-to-execution gate and the "Queued to plan" badge, and the
six-stuck-kill cap with its `STUCK_LOOP_EXHAUSTED:` sentence is untouched — what changed is that the
loop feeding the cap can no longer be manufactured by a seam that certifies an unspecified card.

### Skill-backed workflow steps

<!--
FNXC:WorkflowSteps 2026-08-08-00:00:
FN-7145 locks the execution invariant for skill-backed workflow nodes: naming a skill must load the skill into the step session, not only mention it in prompt text. FN-8461 / GitHub #2388 makes discovery multi-source: enabled-plugin body directories and the optional Compound Engineering root both participate. The executor warns only when the named skill has no viable source after that merge; missing CE configuration alone must not mislead operators when a plugin body resolves the named skill.
-->

Skill-backed prompt/gate nodes run through the same workflow-step session builder as other prompt nodes, but their `config.skillName` is also treated as a resource-loading request when `config.executor` is `"skill"`. These are fields on the node's `config` bag; author-facing shorthand such as `executor: "skill"` refers to `config.executor`, not a root node property. At execution time Fusion merges both the namespaced form (for example `compound-engineering:ce-work`) and the bare form (`ce-work`) into `requestedSkillNames`. Discovery paths are merged from enabled-plugin skill body directories and, when configured, the injected `FUSION_CE_SKILLS_DIR` Compound Engineering install root.

The same contract applies to a `config.seam: "step-execute"` node inside a `foreach` template. Its per-instance implementation session receives the named skill request, while the shared implementation pass keeps the template's skill pin for its lifetime. Missing skills degrade exactly like top-level skill nodes: Fusion logs `[skill-load]` after multi-source discovery and continues with role-fallback skills rather than failing solely because a body is unavailable.

The executor logs `[skill-load]` only when the **named** skill has no viable discovery source after that multi-source merge. Therefore an unset optional CE directory does not warn when the requested plugin skill body is discoverable, and paths for an unrelated skill do not suppress a missing-name warning. CE-root-dependent skills still require `FUSION_CE_SKILLS_DIR` when no plugin or other source delivers their body; absence of every viable source remains a loud warning rather than a silent role-skill fallback.

### Custom workflow authoring

Use the dashboard [Workflow Editor](./workflow-editor.md) to inspect built-ins, tune built-in prompts, duplicate workflows, or author custom workflows. Custom workflows can declare graph nodes and edges, columns/traits, task fields, typed workflow settings, model lanes, optional workflow-step templates, and author-time validation. Use this page for runtime semantics; use the editor guide for the visual authoring surface.

Customized planning prompts may add their own `##` sections to generated task specifications. Fusion preserves those sections when it refreshes the verbatim **Original Description** block after planning, so custom prompt structure can appear alongside the built-in specification sections.

<!--
FNXC:Workflows 2026-06-28-09:50:
Pure-v1 custom graphs remain rollback-compatible by upgrading to trait-less default columns. Capacity dispatch after the workflow-columns cutover is therefore an explicit v2 authoring requirement, not an implicit v1 upgrade side effect.
-->

#### Capacity dispatch for custom workflows

After the workflow-columns cutover, the only automatic queued-work dispatcher is the engine's hold/release sweep. It releases a task from `todo` only when that column resolves as a `hold` column and its hold config uses `release: "capacity"`; it then moves the card to the nearest downstream `wip` column with available capacity.

Because it is the only mover across that seam, a graph run that reaches a hold→WIP boundary does not move the card and must not keep re-asking (RUFU-393): it records the withheld crossing as a durable park episode on the card, and a later dispatch defers on that episode instead of re-running the graph. The sweep then publishes its own measured held reason onto the same episode — `downstream-full`, `move-rejected-or-no-slot`, `no-downstream-capacity-column`, a readiness gate, or `plan-premise-unmet` when the card's own plan premises are what refuse it — and releases the card in the pass that finds room, which clears the episode at the move seam. The held reason is the refusal the release call returned, not a fixed string (RUFU-758): a plan the engine cannot read, a malformed plan contract, and a genuinely refused move are three different facts and each is published as itself, with `move-rejected-or-no-slot` reserved for the refusals that carry no code. The episode is a state record only: it refuses nothing, and every existing release surface behaves exactly as before.

It is a state record that refuses nothing, and after RUFU-558 it is additionally read as a *when*: the sweep reads its own published episode back for the one held reason that has no cheap live re-check — `move-rejected-or-no-slot`, which only the expensive leg (readiness probes, a worktree-slot reservation, an in-transaction move) can produce — and bounds its own re-attempt of that reason to the existing refresh floor (at most four real attempts per card per hour, instead of one per ~15 s poll). This is a cadence bound and not a gate: the live capacity sample still runs unchanged on every pass, so a card held because the lane was full (`downstream-full`) still crosses in the very pass an occupant leaves; an operator promote or event release ignores the episode and probes immediately; a readiness gate (`awaiting-planning`, `awaiting-approval`) is never deferred; a column change clears the episode; and a manual Retry deliberately does not, because Retry re-grants execution budgets, not a worktree slot. No card gains a badge, an error, a pause, or a column change from any of this.

**Unplanned/intake cards never release into a processing column (FN-7648).** The sweep and both explicit release surfaces (`promoteHeldTask` and `releaseHeldTaskByEvent`) refuse to move a card into a `countsTowardWip` column while it is still unplanned: `status === "planning"`, a pending pre-release Plan Review, a durable replan signal, its PROMPT.md is still the bootstrap stub, or it currently rests in a column carrying the `intake` trait. An approval-held card is refused as well. FN-245 removes any operator override from `promoteHeldTask`, so an explicit promote refusal is terminal until planning or plan review genuinely completes. This is trait-based, not keyed on the literal `"todo"` id, so a custom workflow whose intake column is renamed (`ideas`, `Inbox`, ...) is covered the same way as the default workflow's `triage`/"Planning" column. See `docs/architecture.md` § "Workflow-defined columns & traits" → "Execution-entry invariant" for the implementation detail.

#### The unplanned-for-execution refusal names its reason (RUFU-718)

`evaluateUnplannedForExecution` (`packages/engine/src/execution/hold-release.ts`) is the single
decision source for that gate and it returns a **closed reason** next to its verdict. Every refusal
that surfaces to an operator now carries that reason plus a sentence naming the cause and the next
action, so the six conditions no longer share one line of copy:

| Reason | What is actually missing | What the refusal tells the operator |
| --- | --- | --- |
| `plan-review-pending` | No `plan-review` result row satisfies `isPlanReviewSatisfied` (an approved plan fingerprint is not a verdict) | Plan Review is queued from the explicit release and will run; the card releases itself once it reports a passing verdict |
| `human-plan-approval-pending` | The card's own human plan-approval requirement is armed and unanswered | Approve the plan on the card, or send it back for revision |
| `planning-status` | `status === "planning"` with a live planner session | The plan is in flight; wait, then move the card again |
| `needs-replan` | A durable replan request | Run Replan on the card |
| `duplicate-prompt` | The plan text is only a duplicate redirect | Resolve it against the canonical card, or write this card its own plan |
| `seed-prompt` | `PROMPT.md` is still the bootstrap stub | Plan the card first |

The `needs-replan` and `seed-prompt` rows describe a card that still needs a plan, not a card that is
stuck. When the card's own planning run is what died — the row carries the spec run's terminal evidence
(`Specification failed after …`, a legacy `PLANNING_FAILED_EXHAUSTED:` park, or the post-FN-9512
`escalated-reseed` disposition) while the card waits in its planning lane — **Retry** is the action that
moves it: it re-arms the same status for one more planning pass and leaves the specification exactly as the
timeout left it, seed stub or no stub included. Whether a plan exists never decides that admission.

Two refusals can be discharged by the release itself without waiving anything, and the copy reports
what actually happened instead of promising it:

- `plan-review-pending` arms pre-release Plan Review through `seedPreReleasePlanReviewContinuation`
  (`packages/engine/src/plan-review-continuation.ts`) — the same seam the planning handoff and the
  FN-8592 stranded-continuation sweep use. When that seam bails (`active-continuation`,
  `plan-review-passed`, `awaiting-approval`, `paused`, `retry-owned`, `no-pre-release-plan-review`)
  the sentence names the existing owner; the refusal never claims a queue it did not create.
- `planning-status` whose planner session is gone is cleared only when it is provably the sole
  blocker, which is the same `status: null` clear triage performs; the release then continues in the
  same call. A live session keeps the refusal.

The background hold-release sweep arms nothing — FN-8592, FN-8923, RUFU-273, RUFU-288 and triage's
own sweeps stay the sole automatic repair owners, so an explicit operator action arms the owner while
the sweep keeps its single authority.

Two contracts the surfaces must not drift on:

- **The wire code is unchanged.** `rejection` / `code` stay exactly `unplanned-for-execution`; the
  reason selects the `messageKey` instead. FN-8471 shipped a new code with no client case and the
  board printed the raw `board.rejection.unplannedForExecution` key at operators. Every
  reason-specific key has a case in `packages/dashboard/app/components/Column.tsx`, and
  `Column.rejection-copy.test.tsx` loops the closed set so a key that renders as a raw key fails.
- **FN-245's no-waiver contract stands.** No release surface gained a `force`, `allowUnplanned`, or
  synthetic-approval path: `routes-tasks-promote-no-force.test.ts` and the `fn_task_promote`
  parameter census pin it. A refusal performs no lifecycle column move and writes no approving
  `workflowStepResults` row.

Pure-v1 custom workflow definitions (`start` / `prompt` / `script` / `gate` / `end` nodes with default columns) still parse and upgrade by synthesizing the legacy column ids with empty trait sets. That shape is intentional for FN-5769 / issue #1405 rollback compatibility: it can be downgraded back to v1 for older binaries. The tradeoff is that a pure-v1 custom workflow's `todo` column is not a hold column, so tasks can sit in `todo` instead of dispatching to `in-progress`.

For capacity-dispatched custom workflows, author or migrate the workflow as IR v2 and give `todo` and `in-progress` the canonical dispatch traits (the same minimum used by the built-in coding workflow):

```json
{
  "version": "v2",
  "columns": [
    {
      "id": "todo",
      "name": "todo",
      "traits": [
        { "trait": "hold", "config": { "release": "capacity" } },
        { "trait": "reset-on-entry" }
      ]
    },
    {
      "id": "in-progress",
      "name": "in-progress",
      "traits": [
        { "trait": "wip", "config": { "limit": "settings.maxConcurrent" } },
        { "trait": "abort-on-exit" },
        { "trait": "timing" }
      ]
    }
  ]
}
```

If you need the full lifecycle behavior, duplicate `builtin:coding` (or another selectable built-in) and edit the copy so its review and completion columns keep their merge/review/completion traits. FN-7190 keeps selectable built-ins on canonical traits; FN-7192 documents and tests the custom-v1 migration boundary.

### The `archived` trait: a renameable lane, not a system column

The `archived` flag is **restricted on who may declare it, not on which column may carry it.** A
plugin-defined trait may not declare `archived` or `complete`; a custom workflow may put either built-in
trait on a column of any id. So a board is free to call its archive lane `filed`, `vault`, or anything else,
and every behavior below follows the trait rather than the built-in id:

- the board renders that lane (collapsed, lazily paged) although the trait carries `hiddenFromBoard`, and
  excludes it from work-in-progress and flow metrics;
- writing to a card sitting in it is refused — task logging and task-document publication both reject the
  archived parent, on a renamed lane exactly as on the built-in one;
- the store-open archive-reintegration pass **switches itself off** for any project that declares such a
  lane, because on that board a row resting there is archived work rather than a migration leftover. An
  unreadable lane vocabulary skips the pass too: the conservative reading of a failed read is "move
  nothing";
- mission shipped-delivery evidence credits a card filed in it (with its retained cold snapshot) instead of
  reporting it as unfinished;
- branch reclaim, search, analytics, comments re-triage, and the hidden-visibility projection all resolve the
  same declared set.

The one thing a definition cannot do is *union* the literal. Every resolver above asks what the project's
workflow definitions declare, and a board that declares no archived role gets none of these behaviors — even
though the `archived` string remains in its schema as the historical soft-delete sentinel. Code that asks
`column === "archived"` instead of resolving the role is only correct as an explicitly marked
DELIBERATE-LITERAL, and the lifecycle-column census counts such sites.

### Workflow graph integrity validation

<!--
FNXC:WorkflowValidation 2026-06-27-00:00:
FN-7113 makes graph integrity a save-and-run invariant. The central `parseWorkflowIr`/`validateV2` gate rejects malformed author/plugin graphs before persistence, and `WorkflowGraphTaskRunner` re-validates the resolved IR before side-effecting seams so stale or plugin-supplied invalid graphs fail closed instead of partially running or falling back into the wrong legacy workflow.
-->

Workflow definitions are validated through the same central IR gate before they can be saved, imported, AI-designed, selected/materialized for a task, or launched by the graph interpreter. Dashboard routes and workflow tools surface `WorkflowIrError` / `WorkflowCompileError` messages as author-facing validation failures instead of persisting partial definitions.

The enforced integrity classes include:

- exactly one `start` node and exactly one `end` node;
- unique top-level node ids and unique column/field/setting ids;
- every top-level edge endpoint references a declared top-level node;
- no illegal non-rework cycles in DAG-required regions;
- required reachability/dominance rules: every required top-level node must be reachable from `start`, and `parse-steps` must dominate `foreach(source:"task-steps")`; interpreter-owned recovery entry primitives remain valid even when they are re-entered from persisted runtime state instead of the author-facing start path;
- valid node-specific references, including `parse-steps` artifacts, `loop.exitWhen.nodeId`, foreach/loop/optional-group template entry/exit references, and registered plugin workflow-extension keys.

At run time, `WorkflowGraphTaskRunner` resolves the selected built-in or custom workflow, re-runs this integrity validation before any seam, primitive, or custom-node side effect, and fails closed with an `invalid-ir: <message>` reason when the resolved IR is malformed. Once a node side effect has run, runtime failures keep the existing failed-run behavior rather than re-running the legacy pipeline.

**A cleared gate is not re-run on a later pass.** Where an automatic re-entry places the run is decided by one evidence-aware resolver, not by the column the card happens to sit in: a gate node whose latest step result is `passed`, satisfies the Plan Review satisfaction predicate, or carries an operator bypass waiver is treated as released, and the run enters the first main-path node strictly after it. For the built-in coding workflow that node is `parse`, because the Plan Review optional group sits between `plan` and `parse` — so an approved card resumes at step parsing and never re-runs planning or Plan Review, while a card with no released gate still enters at `start` exactly as before. The graph records the ready-for-release seam when the next lane is a `hold → wip` crossing and moves nothing itself; the hold/release sweep is the only mover across that boundary. See `docs/architecture.md` § Resume placement after a released gate.

### Overriding built-in workflow prompts

<!--
FNXC:Docs 2026-06-21-21:22:
Built-in workflows stay structurally read-only while prompt/gate node text is project-tunable, so operators need a resettable prompt-override model without implying graph topology edits are allowed.
-->

Built-in workflow graph structure is still shipped and read-only: nodes, edges, columns, traits, executor configuration, and workflow setting declarations cannot be edited in place. Prompt-bearing nodes are the exception. In the workflow editor, select any `prompt` or `gate` node in a built-in workflow and edit its **Prompt** field to create a project-scoped override.

Prompt overrides are stored per `(workflowId, nodeId, projectId)`. At runtime Fusion resolves the effective prompt as:

1. the stored override for that workflow/node/project, when present and non-empty; otherwise
2. the shipped prompt text from the built-in workflow IR.

This same overlay is used by the dashboard preview, seam prompt resolution during live task runs, synchronous workflow IR resolution used by lifecycle movement, and optional-group gate materialization for non-seam prompt/gate nodes. Empty or whitespace-only prompt edits are treated as reset/delete operations, never as blank prompts.

Use **Reset to default** on an overridden prompt to delete the stored override and return to the shipped built-in prompt. Duplicating a built-in remains the path when you need to change topology, columns, traits, settings declarations, or non-prompt configuration.

## Workflow IR (v1)

Fusion also defines a separate **Workflow Intermediate Representation (IR)** contract in `@fusion/core` for editor↔interpreter graph exchange. The post-implementation quality gates documented on this page are themselves IR constructs now — `optional-group` graph nodes — rather than a separate execution subsystem. For the user-facing visual authoring surface, see the [Workflow Editor guide](./workflow-editor.md).

Workflow IR v1 is a JSON-safe graph document:

- `schemaVersion`: must be exactly `"1.0.0"` for v1 (`WORKFLOW_IR_SCHEMA_VERSION`)
- `metadata`: workflow-level JSON metadata (`name` required)
- `nodes`: node array with built-in kinds (`start`, `prompt`, `script`, `gate`, `end`)
- `edges`: directed links referencing node ids

Contract behavior:

- Parsing is strict: unsupported/missing versions, invalid node kinds, invalid shapes, and dangling edges are rejected at parse time.
- Serialization is stable JSON via `serializeWorkflowIr`; round-tripping `parseWorkflowIr(serializeWorkflowIr(ir))` preserves data.
- `BUILTIN_WORKFLOW_IR_FIXTURE` provides a complete built-in reference flow for parity testing.

Out of scope for v1:

- Plugin-contributed node kinds
- Layout/position metadata for editors
- Execution history/runtime traces
- Migration tooling for future schema versions (future versions should use explicit `schemaVersion` migrations)

### Workflow Runtime

The workflow runtime is the authoritative execution path for task lifecycle work. `WorkflowGraphExecutor` owns graph traversal and routing; workflow node runners own node-kind behavior; runtime primitives and runtime services perform side-effecting operations such as planning, coding sessions, custom-node execution, review, step execution/reset, merge requests, transitions, and audit.

The engine remains the substrate for scheduler dispatch, routing claims, persistence, concurrency limits, process supervision, storage, and audit plumbing. Lifecycle policy belongs in built-in or custom workflows, not in hidden executor/reviewer/triage branches.

The default built-in catalog entry `builtin:coding` is backed by a Stepwise-derived graph with two default-on, toggleable review gates: `plan-review` before execution and `code-review` at the end of implementation. It is the resolver/runtime fallback for tasks with no workflow selection or an explicit default selection. Missing explicit custom selections fail closed as workflow-resolution failures, and corrupt or invalid resolved IR fails with `invalid-ir` instead of silently running the default or a legacy workflow. The built-in IR parses planned steps, executes them sequentially without per-step review, then routes optional quality gates into the merge region:

- `triage` → `plan` → `plan-review` (default-on optional plan review) → `parse-steps` → `foreach(step-execute)` → `browser-verification` (optional) → `code-review` (default-on optional final review) → `merge-gate` / branch-group integration / `merge-attempt` / retry or manual hold → `end`

If the Plan Review reviewer is unavailable before producing a verdict, the task stays in triage as `status: "plan-review-unavailable"` with a short backoff. That retry state is not a replan: Fusion rereads the existing non-empty `PROMPT.md`, preserves it unchanged, and reruns only Plan Review/finalization while holding a global agent concurrency slot for the reviewer lane. The graph applies the same invariant after execution has started: a transient/provider/model/abort Plan Review failure without a `REVISE` verdict remains visible in its current task state and never moves the task backward to `needs-replan`. A reviewer revision verdict moves the task to `needs-replan`; missing/empty/invalid prompt content fails clearly instead of restarting the planner.

**Spec-revision handoff contract (RUFU-1274).** Every writer of the `AI spec revision requested` history line — the dashboard `POST /tasks/:id/spec/revise` route, the reject-plan arms, and the engine's Plan Review REVISE seam — ends its round in planner work or a NAMED counted result; a silent return is forbidden on every branch. The replanning destination is decided by ONE shared resolver, `resolveReplanTargetColumn` (`packages/engine/src/execution/replan-target.ts`): the route keeps a card in place only when the card provably stands at the resolved replanning column, moves it there user-sourced (`moveSource: "user"`, `recoveryRehome: true`) when it does not, and refuses with the stable machine code `spec-revision-no-planning-column` (HTTP 409, zero mutation, one named history line) when the card's workflow declares no replanning column at all. The engine seam states intent before the move (`replanning in '<column>'`, never a completed-move claim) and, after moving, re-reads the live row and writes exactly one named line (`did not reach planning lane '<resolved>' — card remains in '<measured>'`) when the move did not land the card. Both spec-revision arms clear the approval carriers (`approvedPlanFingerprint`, `awaitingApprovalReason`, Plan Review step results) through the same `buildPreservedPlanRespecifyPatch` helper, so a regenerated plan must be approved again and unchanged text cannot read as already approved. An operator-initiated revision never charges the Plan Review ledger: the handoff and refusal lines carry neither the `attempt N/` marker nor the `Workflow revision key:` marker — that grammar is the counter grammar and only the engine seam writes it. The marker line is written BEFORE the engine move, so a refused move still bills the round and the absolute cap of 8 remains reachable.

Workflow Plan Review is separate from manual plan approval. Project `planApprovalMode: "auto-approve-all"` bypasses only the final manual `awaiting-approval` plan gate after the plan is specified and any enabled Plan Review passes. Workflow mode follows the workflow `requirePlanApproval` setting, while project `require-all` requires manual approval for every plan. None of these choices disables Plan Review or other explicit safety gates.

### Closing stale or duplicate work from Plan Review

The built-in **Plan Review** optional group alone accepts a fourth structured verdict:

```json
{"verdict":"CLOSE_NO_OP","notes":"DUPLICATE: FN-1234 already covered"}
```

Use it only when implementation should not begin because the premise is stale, the work is already satisfied or redundant, or another task already covers it. `notes` must begin with one of the existing no-op sentinels: `PREMISE STALE:`, `NO-OP:`, `NOOP:`, `REDUNDANT:`, or `DUPLICATE:`. For known duplicates, write `DUPLICATE: FN-NNNN ...`; Fusion preserves that canonical task ID in the Plan Review result.

A valid close follows the graph's explicit terminal no-op route before parsing or implementation: it records a passed `CLOSE_NO_OP` Plan Review result, marks the task as no-commits-expected, records the reason, and completes it without replan or an implementation agent session. This is distinct from `REVISE`, which requests a corrected plan and follows the bounded replan route.

`CLOSE_NO_OP` is not a generic review verdict. Code Review, Browser Verification, post-merge review, and custom non-Plan groups treat it as malformed/unknown output under their existing gate or advisory policy. A Plan Review close with empty/non-sentinel notes, or a custom workflow that has no explicit `outcome:close-no-op` terminal route, stays held at Plan Review with failed close evidence; it does not execute, replan, or fabricate a task error.

**RUFU-844 / RUFU-1097 — what an accepted close is evidence of.** One identity, `isTerminalPlanReviewCloseRow`, decides whether a `passed` + `CLOSE_NO_OP` row is an *accepted* close (leading sentinel in `notes`, and not `supersededAt`). Four authorities read that one identity, and each answers a different question, so "it is a close" never settles which of them it satisfies:

| authority | question | accepted close |
|---|---|---|
| `isPlanReviewSatisfied` | may the card **execute**? | satisfies it (RUFU-844) |
| `evaluatePreMergeApprovals`, `getTaskHardMergeBlocker`, `evaluateNoCommitsNoOpFinalize` | may it **land**? | approves it (RUFU-1097) |
| `classifyPreMergeGateEvidence` | may a manual move carry it into a **complete** lane? | `satisfied` (RUFU-1097) |
| `isGateReleased` | may a resume walk **past** the gate? | does **not** release it |

The last row is the one that looks like an oversight and is not: a close is a decision to stop, so releasing it forward would let a resumed card execute the steps it just closed. Before RUFU-1097 the two may-land doors refused an accepted close while may-execute accepted it, which stranded exactly the cards whose Plan Review had already answered: they sat `in-review` awaiting an operator `bypass-review` voucher, and a manual move to `done` was refused as `complete-lane-gate-evidence`. A close with a missing or misplaced sentinel, or a superseded one, still fails every may-land authority the same way it did before — the widening covers accepted closes, not the verdict token. The stricter authority remains the merge door: an accepted close whose row also carries `remediationArchivedAt` is still refused there, and is reported as that classifier's one permissive divergence rather than hidden.

**FN-7559 (superseded by FN-7732) — telling the holds apart:** Plan Review parks a task with its own distinct statuses (`needs-replan` for a revision verdict, `plan-review-unavailable` for a reviewer-outage retry), so it never renders identically to a plan-approval hold. A separate triage release-authorization gate used to also use `status: "awaiting-approval"` with a distinct `awaitingApprovalReason: "release-authorization"` discriminator and its own dashboard label; that gate was removed (it over-fired on AI-authored specs that merely mentioned release tooling — see `b5b0458`, FN-7732). Releases are kept out of Fusion by agent instruction instead (AGENTS.md → "Releasing"), not by an engine/UI gate. The `Task.awaitingApprovalReason` field and its `"release-authorization"` value are kept only so legacy rows deserialize; any task that still carries the legacy value now renders as an ordinary manual plan-approval hold.

**FN-7569 / FN-8008 — manual plan approval is idempotent against unchanged plans:** approving a plan under the manual gate records a fingerprint of the approved `PROMPT.md`, normalized to ignore deterministic `## Original Description` and Frontend UX hygiene sections. If the same task is later re-specified — a `needs-replan` replan, a Plan Review reviewer-outage retry, or a self-healing rebound back to `triage` — the manual gate detects the unchanged operator-authored plan and proceeds straight to `todo` instead of re-parking at `status: "awaiting-approval"`, regardless of whether those generated sections were injected before either fingerprint was calculated. A genuinely revised Mission, Steps, or File Scope still produces a different fingerprint and re-asks as before. Reject Plan clears the fingerprint and deletes the plan for regeneration. The retained spec-revision API instead clears the fingerprint and supersedes current Plan Review evidence while retaining the old plan strictly as revision source, so unchanged text cannot skip the required replan and re-approval episode; this capability is no longer exposed as a task-menu button. The idempotency check runs only inside the manual gate, strictly after Plan Review has made its independent decision; project `auto-approve-all` bypasses that gate.

**FN-408 — per-card human plan validation:** a task created with the human-validation toggle carries its own requirement, independent of the project `planApprovalMode`. It is mutually exclusive with Fast execution: arming it neutralizes `executionMode: "fast"` at creation and update, and the shared `isFastExecutionMode` predicate reports an armed card as non-fast, because Fast bypasses every pre-merge optional group (plan review included) and the planning seam nodes, and triage skips fast cards entirely — an armed fast card would never produce a plan, never satisfy Plan Review and never offer a decision. Its mandated order is **plan → Plan Review satisfied → human decision → execution**, so triage deliberately does *not* apply its ordinary pre-review approval stop to these cards: finalization completes and Plan Review is seeded even under `require-all`. Only once the review result is satisfied does the card publish `status: "awaiting-approval"` with the distinct reason `human-plan-approval`, in the same durable write as that review result.

Because arming the option is meaningless without a review to validate, creation force-enables the standard Plan Review group even when a previous Fast selection had cleared the optional steps, and refuses the combination outright when the chosen workflow offers no compatible plan review. Release admission does not key on `status`: every surface (background hold release, explicit promote, expedite, direct move, restart recovery, continuation resume) converges on one predicate that reads the durable decision, so a stop between the review write and the status publication cannot open an execution window. Planning and review themselves stay admissible — arming the option never blocks the planner or the reviewer.

A decision is valid only for the exact plan **and** the exact review episode it was made against. Rejecting a plan supersedes its review result, so the next review starts a new episode: even a regenerated, byte-identical plan (same `approvedPlanFingerprint`) requires a fresh decision. `approvedPlanFingerprint` alone is never human proof — triage and Plan Review write it automatically. Approve carries an operator note forward into implementation; Reject carries an operator message back to the planner as a real revision, preserving the rejected plan as revision source.

`builtin:legacy-coding` is backed by the original monolithic `BUILTIN_CODING_WORKFLOW_IR`: `planning` → `execute` → optional quality gates → `review` → merge region.

`builtin:stepwise-coding` displays as Coding (per-step review). It is backed by `BUILTIN_STEPWISE_CODING_WORKFLOW_IR`; it keeps the same lifecycle columns/traits while adding the default-on optional Plan Review before `parse-steps`, modeling per-step parse/execute/review/rework as authored graph structure, and retaining the post-foreach optional Code Review gate before its final review/merge region.

`builtin:marketing` is a non-coding content workflow with marketing-specific columns (`ideation`, `backlog`, `drafting`, `editorial-review`, `published`) and prompt seams for content brief, draft, and editorial review. Its draft stage saves the primary content deliverable as a task document for human review, while the workflow uses the same lifecycle traits (`intake`, `hold`, `wip`, `merge-blocker`, `human-review`, `complete`) and the same merge-gate/branch-group/merge-attempt primitive region as coding workflows, so scheduler, capacity, review blocking, and merge orchestration behavior remain standard.


<!--
FNXC:CompoundEngineering 2026-06-27-23:05:
FN-7149 changes the CE workflow note from HTML report-only-only to DOM-safe-or-report-only. Operators need to know markdown behavior is unchanged, while HTML writes are atomic, idempotent, DOM-validated, and refused back to report-only on any safety failure.

FNXC:CompoundEngineering 2026-06-28-09:03:
FN-7159 adds a canonical HTML checklist representation, allowing ce-doc-review to repair malformed HTML checklists through the same DOM-safe helper. Keep the operator-facing note explicit that checklist repair is canonical-shape-only and still refuses to report-only on any safety failure.
-->

`builtin:compound-engineering` is plugin-gated by `fusion-plugin-compound-engineering`. Its graph runs `/ce-plan` first and expects the CE plan document artifact under `docs/plans/`; an optional default-off `ce-doc-review` advisory step can then review plans without blocking merge. Markdown plans retain safe autofix and Append-to-Open-Questions behavior, while HTML plans support DOM-safe in-place mutation only after parse/anchor/visible-text/protected-region validation with atomic, idempotent writes. HTML checklist hygiene additionally supports canonical checklist repair when the helper proves the stable CE HTML checklist representation deterministically; any safety failure falls back to report-only with no write. Implementation runs `/ce-work`, merge-blocking code review runs `/ce-code-review`, and the PR lane runs `/ce-commit-push-pr` then `/ce-resolve-pr-feedback` before Fusion's native merge seam. When project `autoMerge` is off, that merge seam no-ops into manual review instead of forcing an unattended board merge, so the CE-created pull request remains the human merge path.

During triage/planning sessions, agents can call `fn_workflow_list` to discover available built-in and custom workflows and read their descriptions before routing work. They can call `fn_workflow_select` only when the user explicitly requested a workflow or when selecting a workflow for a task they created, and they can pass `workflow_id` when creating child tasks with `fn_task_create`; decision-only or investigation tasks can also set `noCommitsExpected` / `**No commits expected:** true` when no code changes are expected. The built-in triage thresholds, decision-only verb list, and default routing IDs are workflow-native typed settings resolved from the selected workflow.

#### Runtime invariant criterion

Workflow-driven coding runs must preserve observable task transitions and reliability invariants: file-scope guards including `FileScopeViolationError`, squash/merge contract, recovery expectations, `autoMerge:false` terminal-until-merged, and `moveTask(in-progress→todo)` hard-cancel semantics.

For grouped branch flows (`branch_groups`), auto-merge precedence is split: per-task `autoMerge` controls member→group-integration landing, while group `autoMerge` controls group→default-branch promotion eligibility.

#### IR-gap reconciliation (v1)

The workflow redesign brief references `agent-call` nodes and typed edges (`success|failure|conditional|fan-out-join`), but shipped v1 IR only supports node kinds `start|prompt|script|gate|end` plus optional string edge `condition`.

Current reconciliation in v1:

- `agent-call` semantics are represented using existing `prompt` nodes with `config` fields (for example stage/role metadata).
- Typed-edge semantics are represented using `condition` token conventions.

FN-5769 evaluated whether those conventions required a `1.1.0` schema bump and recorded the answer as **no**: the current `prompt` + `config` and canonical `edge.condition` token conventions are sufficient for the parity-critical interpreter rollout, so they remain the canonical v1 contract until a future consumer needs stronger schema-level validation or discoverability.

### Workflow IR v2 — columns, traits, hold & split/join nodes

The `workflowColumns` track introduces **IR v2** (`version: "v2"`), where a workflow additionally defines its own **columns** (`{ id, name, traits: [{ trait, config }] }`), places nodes in columns (`node.column`), and gains `hold`, `split`, and `join` node kinds. Columns become first-class, workflow-defined task state carrying composable **traits** (declarative flags + lifecycle hooks); this generalizes the fixed pipeline + the `gateMode` semantics documented below into per-column trait configuration. v1 graphs still parse and upgrade by synthesizing default-workflow columns. The column/trait model — the trait vocabulary, the substrate/policy line, the transition authority, and the graduation gate — is documented in **`docs/architecture.md` § 9 "Workflow-defined columns & traits"** and the **Concepts** glossary (column, trait, lane, hold node, split/join, default workflow, `transitionPending`). The whole v2 model is gated behind `experimentalFeatures.workflowColumns`; with the flag off, the v1 IR and the graph-native quality-gate model below are unchanged.

### Workflow IR v2 — per-column agent assignment

A v2 column can optionally name a **permanent agent** from the agent registry, staffing every card that flows through it once instead of node-by-node or task-by-task. The binding is a first-class optional field on the column (not a trait — traits are board-transition policy; this is execution identity):

```ts
{ id: "review", name: "Review", traits: [],
  agent: { agentId: "agent-001", mode: "defer" | "override" } }
```

**Binding shape.** `agent.agentId` is a non-empty registry agent id; `agent.mode` is `defer` or `override`. The field is omitted entirely when unset — a column with no `agent` key yields no binding, and the built-in default workflow carries none (it stays byte-identical, the parity oracle). Adding a binding forces the workflow to v2.

**Which column governs.** The binding keys off the node's **declared** IR column (`node.column`), never the task's current board lane. A node with no declared column resolves normally (no column agent), even when other columns carry override bindings.

**`defer` vs `override`.**

- **`defer`** — the column agent is the default *only* when the work carries no agent/model settings of its own. "Own settings" is all-or-nothing: an own agent identity **or** a complete `modelProvider`+`modelId` pair suppresses the column agent entirely. An incomplete model pair (provider with no model id) does **not** count as own settings, so the column agent still wins (matching the executor's both-present model rule). The column agent is never blended with own settings — filling only the missing half would create hybrid identities that are impossible to audit.
- **`override`** — the column agent supersedes node-level and task-level agent/model settings: identity, model, **and** persona.

**Where it applies.** The effective agent governs all session-running work attributable to the column's nodes: custom prompt/gate/script nodes, the execute seam's coding session, and step-execute sessions. Raw CLI script nodes run no session, so the binding is a no-op there (the skip is audited). Every adoption is logged (`running as column agent '<id>' (<mode>)`) so the audit trail explains who ran and why.

**Foreach template inheritance.** A node inside a `foreach` template subgraph inherits the **enclosing foreach node's** column, unless the template node declares its own `column` (which then wins). Each per-step instance session is attributed to the resolved column agent.

**Principal semantics.** The effective column agent becomes the **principal**, not merely a model source. Action gating is computed for the agent actually running (a security boundary — never `task.assignedAgentId` when an override governs). Heartbeat serialization follows it in both directions: a column agent with `allowParallelExecution=false` is serialized like an assigned agent, the engine re-dispatches tasks whose *effective* column agent matches (not only `assignedAgentId` matches), and the heartbeat scheduler never lets a column agent heartbeat concurrently with its own override session. A workflow-definition edit or agent `runtimeConfig` change that re-keys the effective agent/model hot-swaps a running session, the same way a `task.modelProvider` change does today.

**Missing-agent fallback.** A missing or deleted agent at resolution time logs and falls back to normal resolution — a live session is never aborted because its column agent was deleted mid-flight.

**Ownership transfer does not abort a bound session.** When a card is re-assigned or un-assigned, the executor aborts the previous owner's in-flight work — but only when the assignee field actually governed that session. If the live session's effective column-agent principal is the same agent (`lastEffectiveColumnAgentId`), the binding, not the stale `assignedAgentId`, owns the session's lifecycle, so the transfer teardown is deferred to the column-agent watcher and recorded as `task:assignee-transfer-abort` with outcome `column-binding-deferred`. Ownership movement alone therefore never kills bound column work. The teardown is likewise bounded by lane: while the card sits in a review lane, a live prompt-lane (workflow-step) session — the Code/Plan Review itself — is never aborted by a transfer, because an interrupted review produces no verdict and leaves that required gate stuck for operator bypass. The lane is resolved from workflow traits, so a renamed review column is honored. Every other transfer abort holds the new owner's heartbeat wake out of the card's worktree until the teardown resolves — see `docs/agents.md` ("Ownership transfer is atomic with the live execution session").

### Durable intake executor owner

New tasks receive a stable `assignedAgentId` before insertion. Creation resolves an explicit eligible executor first, then the first reachable execute-node column binding, then the eligible durable executor pool ordered by active session, creation time, and ID. Planning and review principals remain separately fenced by workflow work items; a planner or reviewer binding never becomes the durable implementation owner. `workflowId: null` disables graph steps but still resolves an owner from the executor pool. The only successful null-owner case is a project with no eligible durable executor, which emits `task:intake-owner-unresolved`; public request and tool payloads cannot opt out of ownership resolution.

**Pool eligibility excludes an audit-only lane (RUFU-353).** "Eligible" for the *automatic* pool includes `isAgentAutoAssignable`, which refuses any agent whose `runtimeConfig.auditOnly` charter is set, so an advise/investigation lane is never named the durable owner of implementation work by a choice nobody made. The explicit-eligible executor branch is unaffected — an explicitly named charter agent still resolves `selected` — and a project whose only executors are charter lanes is simply the pre-existing zero-eligible case: null owner plus `task:intake-owner-unresolved`, with no new reason code.

**Flag requirements.** Column agents act only when **both** `experimentalFeatures.workflowColumns` and `experimentalFeatures.workflowGraphExecutor` are on; with either off the binding is inert (config is still stored and round-trips — only execution is gated), and the editor surfaces that the picker is disabled with a tooltip naming both flags.

**Write-time validation.** Saving a workflow validates agent references: an unknown `agentId` is rejected with a typed 4xx naming the column. Binding an agent whose permission policy is broader than the project default requires an explicit policy-escalation confirmation (`confirmPolicyEscalation`) at save time, so override cannot silently re-key action gates to a more-privileged agent.

### Workflow IR v2 — step inversion (foreach, loop, step-review, parse-steps, code, notify)

The **step-inversion** track makes task *steps* themselves workflow-modelable. The default Coding (Auto) workflow uses that graph-owned execution model: planning produces `PROMPT.md`, default-on Plan Review can approve the plan before execution, `parse-steps` writes the canonical step list, and `foreach` runs each step sequentially before the optional final Code Review gate. `builtin:legacy-coding` preserves the original monolithic `execute` seam for tasks that should not use graph-owned step execution, while `builtin:stepwise-coding` keeps the heavier per-step review/rework loop for work that needs review after every planned step. Step inversion remains additive to IR v2 for custom workflows that want to model their own step policy.

#### `parse-steps` node — step list as graph structure

`parse-steps` reads a declared **artifact** and runs a named **parser** to write the canonical step list (`Task.steps[]`). Config: `{ artifact: <key>, parser: "step-headings" | "json-steps" | "plugin:<id>:<parser>" }`. The step-heading parser, triage numbering validation, and step-session slicing use one canonical heading matcher, so `(depends: …)`-annotated headings are ordinary numbered headings.

- Built-in parsers: `step-headings` (the `### Step N:` convention) and `json-steps` (a `[{ name, depends? }]` JSON document). A Markdown `(depends:)` token is an **authored heading label**: `(depends: 2)` names the heading `### Step 2` of the same document, never the second entry of the parsed list, and it is validated before projection. The token is written **immediately after the heading label, before the colon** (`### Step 2 (depends: 1): Verify`) and that is the only position an author should write. The same token **after** the colon (`### Step 2: Verify (depends: 1)`) is read as a legacy position whose numbers are still heading labels, but it is accepted only when every heading label in the document ascends in heading order, so a plan that violates that order refuses the trailing form while the prefix form still resolves. A `0` names the first step only in a plan whose headings number from `0`; in a plan numbering from `1` it names no heading and the plan is refused. Because the token has to name a heading, a document carrying a token-bearing annotation must number its headings as an exact sequence — `0..n-1`, or the legacy exact `1..n` — and numbering that is neither (a gap, a repeat, or labels like `12/99/2`) is refused as `ambiguous-labels`, naming the annotated heading. A token equal to its own heading label states no prerequisite and resolves to the immediately preceding step. JSON and plugin parser output use persisted 0-based indices. Both preserve the difference between an absent dependency annotation/key and an explicit empty dependency list. Plugins register additional parsers under `plugin:<pluginId>:<parserId>`.
- Outcomes: `success`, `outcome:no-steps` (parsed cleanly, zero steps — routable, defaults to success), `outcome:parse-error` (malformed artifact or a throwing/unavailable plugin parser — fail-closed, routable, defaults to failure). A plugin parser never crashes the run.
- A refusal the planner can repair is a different disposition from a `parse-error`. When the step list parses cleanly and only a `(depends:)` coordinate is unusable — malformed, ambiguous numbering, an unknown, duplicate, self/forward or out-of-range label — the node fails with the value `invalid-plan-dependency:<diagnostic>` instead of `parse-error`, which returns the card to its own workflow's planning lane as `needs-replan` through the same plan-repair door a rejected Plan Review uses (re-plan, no execution retry budget burned, no checkout held) rather than leaving it unclaimed in an execution lane or terminalizing it. When the move genuinely cannot happen — review-lane containment, a workflow that declares no planning lane, or a destination refusing at capacity — the card is held `needs-replan` in place and its History line names the cause. The `foreach` expansion's DAG gate produces the same value and shares the disposition; that refusal fails before any template instance is materialized (an empty visited list), so the disposition keys on the value alone. `parse-error` therefore means infrastructure — an unreadable artifact, an absent document, an unavailable plugin parser — the classes no planner action can repair. Every refusal value carries the authoring facts beside the sentence the rest of the system matches on: which annotation positions the parser reads, the heading labels the plan actually declares, the frame they number from, and where a `0` is valid.
- **Zero executable steps is the same class of refusal (RUFU-693).** When `requireStepsUnlessNoCommits` is set
  and the artifact yields no step at all, the card is returned to its workflow's planning lane as
  `needs-replan` and the plan is rewritten. Neither half alone works: `failed` has no planning claimant, and a
  `needs-replan` parked in an execution lane is read by nobody -- measured at 8+ minutes unclaimed. `failed` is
  therefore never written for this outcome, and the card does move. A card with `No commits expected: true`, a
  fast-mode card, or a `DUPLICATE:` redirect keeps its own route and still parses to `outcome:no-steps` success.
- **A refusal writes nothing to the step list (RUFU-1018).** Only committed outcomes replace `Task.steps[]`: the parsed plan, the Fast-mode single synthetic step, or a zero-step plan that commits to `outcome:no-steps`. Every refusal — `outcome:parse-error`, `invalid-plan-dependency:<diagnostic>`, `missing-implementation-steps`, and `pin-mismatch` — returns before the ledger is touched, so a refused plan leaves the card with the step list it already had and an empty ledger still means only that the card is new, Reset, or legitimately declares no steps. The replan lane's `no step progress was cleared` History line for `outcome:missing-implementation-steps` is therefore a measured fact, and the `ledger-progress` evidence RUFU-300 resume placement reads survives every refusal.
- It is the **only** graph-side writer of the step list, and **must dominate** (precede on all paths) any `foreach(source:"task-steps")` — a validator rule that prevents merging a task that reached the foreach before steps were parsed.

#### Publishing a specification — one generation per section

`PROMPT.md` is the plan, so a specification publication decides two things and only two things: whether the submitted bytes may be the durable document, and what step list that document implies.

- **One generation per section.** Each lockable section (`Mission`, `File Scope`, `Steps`, `Completion Criteria`, `Do NOT`/`Non-Goals`, `Dependencies`, lineage) may appear at most once outside the generated `## Original Description` region, and that region is the only place a second `## Original Description` heading may live. The one detector is `inspectPromptDocument`, a report over `canonicalizePlan` — aliasing is the spec lock's rule, so `## Non-Goals` beside `## Do NOT` is one section and never a duplicate.
- **A quotation is not a duplicate.** Headings inside the fenced operator-request region are verbatim operator text. They never count against the single-generation rule and never become board steps: the step parser reads the document with that region masked. A document whose only repeated heading sits inside the fence publishes cleanly.
- **A refused write leaves the card exactly as it was.** `updateTask({ prompt })` validates before the row commits, so a refusal writes nothing at all: the previous document, its step list, and its plan-approval evidence are untouched, and no lane parks the card. The planner hears it as a typed refusal — `fn_task_prompt_write` reports `duplicated-prompt-section` with an instruction ("fold the older copy's decisions into the current one, or leave it inside the fenced region, then resubmit"), never as a store outage to retry. A submitted specification materially smaller than the accepted one is refused the same way as `prompt-shrink-rejected` (RUFU-534): the message names the prior and submitted byte counts plus the largest stored `plan` revision to recover from, and instructs the writer to re-issue the **complete** specification rather than retry the shorter text. No AI prompt-write surface — planner, Plan Review repair, or reviewer repair — can authorize a shrink; only an operator edit through the task-update route can. Planning finalization, which writes `PROMPT.md` without going through the store, runs the same report on its own post-hygiene string and skips a rewrite that would violate the rule, reporting it as an ordinary deterministic spec failure that the Plan Review replan budget already owns.
- **The board cannot lag the document.** A prompt replacement re-derives `task.steps` from the submitted bytes in the same transaction: the document chooses which steps exist and in what order, a step that survives by name keeps its status, a step the new document no longer declares is dropped and named in the card's History, and review remediation steps keep their provenance. This store-side derivation is distinct from the `parse-steps` node's wholesale replacement — two actors, two policies, one parser. An `updateTask` call that passes `steps` explicitly is a deliberate list write and is not overridden.
- **A malformed plan is refused, not repaired.** Unparseable `(depends:)` coordinates or repeated headings refuse the publication rather than persisting a plan that cannot schedule.

#### The persisted step list is a derived projection (RUFU-625)

`Task.steps[]` is not free-standing data. The canonical invariant is:

```
steps = PROMPT.md headings (parseStepHeadings) + justified duplicate rows
        (remediation `Fix:` rows, marked replay occurrences, the code-owned remediation verification gate)
```

Every name in the stored list therefore came from that card's own document, or carries proof it is something
else: structural provenance on the row, or the one name the code itself appends per review-remediation wave
(`REMEDIATION_VERIFICATION_STEP_NAME`). Two independent defects broke that on live cards (a step name collapsed
to the tail of a `(depends:)` annotation — `3)`, `2,3,4)` — and the trailing step duplicated up to 11x), and the
archive round-trip writer re-materialized both, so drift reproduced itself across re-plans. See
[`docs/solutions/data-integrity/persisted-steps-drift-from-prompt-md.md`](solutions/data-integrity/persisted-steps-drift-from-prompt-md.md)
for the proven mechanism.

- **A step name must be persistable and round-trippable.** The one predicate is `classifyStepName` /
  `isStepNamePersistable` in `packages/core/src/tasks/step-parsers.ts`, exported through every barrel so the
  parser, the store seam, the engine and the audit scripts share it. It refuses a name matching
  `^\d+(,\d+)*\)$` — the annotation remnant, which is not a title — and a name that cannot be read back from a
  `### Step i: <name>` heading: one carrying a literal `(depends:`, a newline, or a leading `### `.
  `parseStepHeadings` now throws `StepNameValidationError` rather than returning a refused name, so a remnant can
  never be produced from markdown again. It is deliberately not a `StepDependencyValidationError`: that class
  means unusable `(depends:)` coordinates and routes to plan repair; a refused *name* is a different authoring
  defect.
- **The write guard validates what a write introduces, not the whole list.** Both persist surfaces — the
  wholesale `steps` patch in `updateTask`, and `updateStep`'s read-modify-write of the entire task — compare the
  incoming list against the stored one read inside the same locked operation and refuse only a row that *this*
  write adds or renames. A status transition (`pending → in-progress → done`, `skipped`) is never a delta. The
  guard is scoped this way on purpose: 59 live cards were measured already carrying a remnant name or an
  unmarked duplicate, and a whole-list validator would have refused their ordinary progress updates — and the
  operator's own `fn task step` — over data this card does not repair by default. A drifted card keeps working;
  the seam adds one deduplicated `[integrity-warning]` History line naming the rows it inherited, and the audit
  below is what counts them. A genuine whole-list authoring write (an explicit `steps` patch that differs from
  the stored list, the `parse-steps` node's replacement) is judged outright and refused when it would introduce
  the violation; the refusal drops the `steps` field, keeps the rest of the patch, and never coerces the caller's
  data into a canonical form it was not given. `normalizeTaskFromDiskImpl` stays read-tolerant: a guard belongs on
  a write, never on a read.
- **A duplicate is justified by the one shared predicate, not by luck.** `isStepDuplicateJustified` is the single
  answer for all three classes, and every surface that counts or drops a duplicate asks it:
  - a `Fix:` row carries `TaskStep.remediation`;
  - a replayed occurrence carries `TaskStep.replay` (`{ occurrence, sourceIndex, appendedAt, authority }`,
    JSONB-additive, no migration) and inherits the replayed row's `dependsOn` verbatim. `reopenLastStepForRevision`
    appends a second row for the trailing step *by design* — a completed step is immutable execution history — but
    it used to write a byte-for-byte copy with no marker, which is why 11 legitimate replays read as corruption.
    The unaccounted review-bounce arm respects the same `ABSOLUTE_MAX_AUTOMATIC_REVIEW_REVISIONS` ceiling the
    accounted arm already enforces, and a refused append reports `null` instead of silently claiming a row landed.
  - a verification occurrence carries the code-owned gate name. `planRemediationPlacement` appends exactly one
    pending `Testing & Verification` row per remediation wave so a revised card must verify again, and the plan's own
    trailing verification heading carries that name; the earlier completed occurrences of it are finished history
    that no writer may renumber or delete. Judging them corruption made every remediated card look drifted.
  Marking applies to future appends only — pre-existing unmarked copies stay unmarked until an operator repairs them.
- **The archive round-trip cannot lie about the list it wrote.** `generatePromptFromArchiveEntryImpl` emits one
  `### Step i: <name>` heading per stored row, in stored order, and re-serializes `(depends: …)` in the coordinate
  form the parser expects — it used to drop every dependency edge. A stored name the parser would refuse is never
  emitted as an ambiguous heading: it is replaced by a stable position-derived stand-in and warned. The identity
  guarantee is proven by reading the generated document back through `parseStepHeadings` — the regenerated list
  matches the stored rows in length, order and names (asserted in `step-integrity.test.ts`). Step statuses and row
  provenance are not carried by markdown headings at all: `restoreTaskFromArchive` projects the archived rows
  unchanged, so a restore never rewrites an archived card's statuses.
- **Report drift, do not silently rewrite it.** `scripts/audit-step-drift.mjs` is the operator surface:

  ```bash
  node scripts/audit-step-drift.mjs --project-root <exact-project-root>            # report-only (default)
  node scripts/audit-step-drift.mjs --project-root <root> --card RUFU-281          # one card
  node scripts/audit-step-drift.mjs --project-root <root> --apply                  # explicit repair
  ```

  It reads the raw **authoritative** row through `TaskStore` — never `.fusion/tasks/<ID>/task.json`, which is a
  compatibility mirror the board does not read, and never a projected read such as `getTask`, which re-derives
  `steps` from `PROMPT.md` whenever the stored array is empty and would report an unparsed card as perfectly
  clean. An empty stored array is classified `unparsed`, not drift. A card whose `PROMPT.md` the parser refuses is
  reported `parser-rejected` rather than guessed past. `--apply` repairs only two provably safe classes — a stub
  name whose document now parses cleanly, and an unjustified duplicate the canonical list proves wrong — through
  the guarded store update path (which it reads back to prove landed, because a guard that drops a refused field
  does not throw), preserves `done`/`skipped` status by index, never deletes a `Fix:` remediation row, never drops
  a justified verification occurrence, never drops a duplicate that still carries live work, remaps `currentStep`
  onto the shortened list (and withholds the whole repair rather than leaving the cursor past the end), skips
  `userPaused` cards with a reason, and writes one audit entry per repaired card. It issues no SQL and writes no
  task artifact itself. Exit code 0 on findings; non-zero only on a tool failure.

#### `foreach` node — a per-step template region

`foreach` instantiates an inline template subgraph once per planned step. Config:

```
{ source: "task-steps", template: { nodes, edges },
  mode?: "sequential" | "parallel",      // default sequential
  isolation?: "shared" | "worktree",     // default: shared (sequential), worktree (parallel)
  concurrency?: number,                   // parallel only, 1..8, default 2
  maxReworkCycles?: number }              // default 3, cap 10
```

- The template has exactly one entry and one exit. A `step-execute` seam node is legal **only** inside a foreach template; `step-execute` may not appear in `split` branches.
- Expansion happens when the walk reaches the node; the step count is **pinned** at expansion and persisted (PROMPT.md edits afterward do not re-expand — a `pin-mismatch` failure surfaces if the live step list later disagrees on resume).
- Zero steps → the foreach traverses its `success` edge immediately (no merge blocker, matching today).

#### `loop` node — a bounded repeated template region

`loop` repeats an inline template subgraph until a configured output condition matches or a budget is exhausted. Config:

```ts
{ template: { nodes, edges },
  exitWhen: {
    type: "output-contains", value: string, nodeId?: string
  } | {
    type: "output-matches", pattern: string, flags?: string, nodeId?: string
  },
  maxIterations?: number,                  // default 3, cap 50
  timeoutMs?: number }                     // default 300000, cap 3600000
```

- The template has exactly one entry and one exit. If `exitWhen.nodeId` is omitted, the loop tests the template exit node's output.
- Loop templates may contain ordinary workflow nodes, but not nested `loop`/`foreach` regions, foreach-only `step-execute` seam nodes, rework edges, or normal cycles. The repeated execution is represented by the loop node itself.
- Success emits the normal `success` outcome and writes `node:<loopId>:loop` context with `iterations`, `exitReason: "matched"`, `finalValue`, and per-iteration history.
- Exhausting `maxIterations` emits `failure` with value `loop-iteration-exhausted`; exceeding `timeoutMs` emits `failure` with value `loop-timeout`. Authors can route those via `outcome:loop-iteration-exhausted` or `outcome:loop-timeout` edges.

#### Parallel mode & the `(depends:)` annotation

`mode` and `isolation` are independent axes. `parallel + shared` is rejected (concurrent writers in one worktree are unguardable). Under `worktree` isolation each instance runs in its own worktree/branch off a common base, with an **ordered integration stage** that lands step branches in step order (done iff integrated); a rebase conflict routes `outcome:integration-conflict` (default: rework on the updated base, budget-counted).

Per-instance `worktree` isolation, including the implicit default for `mode: "parallel"`, is not supported for workspace (multi-repo) projects. It fails fast with `worktree-isolation-unsupported-workspace`; use `mode: "sequential"` with `isolation: "shared"` for workspace projects.

### Workspace workflow admission

Workspace planning runs read-only from the workspace root and acquires no repository checkout. When the first write-capable execution node starts, Fusion acquires task-ID-named worktrees for every repository configured in `.fusion/workspace.json`; later workflow nodes do not select repositories or add checkouts on demand. The configured set is persisted as the confirmed repository scope used by Code Review, verification, and landing; planning no longer proposes a `## Repository Scope` heading.

Before a prompt Plan Review is dispatched, Fusion checks every task worktree's dependency readiness. It retries ordinary unresolved matrix rows once, but cannot infer a command for `unrecognized` package-manager evidence. An inferred uv runtime mismatch or ambiguous extras/groups selection is a deterministic project-configuration hold: its high-severity finding includes declared requirement, observed launcher versions, refused command, and the `worktreeInitCommand` escape hatch, and it does not enter the replan loop. Other remaining `unresolved` or `unrecognized` worktrees produce the ordinary Plan Review `REVISE` with output beginning `Dependencies are not installed.` and one high-severity finding per repository. The planner repairs them through `fn_install_worktree_dependencies`, which records only engine-observed command exits or a reasoned `none` resolution. The existing Plan Review revision budget and `planReviewReplanCap` bound only that transient/ordinary loop; exhaustion parks `awaiting-approval` with reason `plan-review-replan-cap`, never an approval. A missing or unreadable dependency probe is `not-determined`, logged, and dispatches the review unchanged.

Parallelism is opt-in *per step by the planner*, not asserted by the workflow author. If deterministic validation rejects a generated plan, Fusion holds it for repair instead of releasing it for execution. A step depends on the previous step unless its PROMPT.md heading carries a `(depends: N,M)` annotation naming the authored heading labels it must wait for. Write that annotation immediately after the heading label and before the colon (`### Step 2 (depends: 1): Verify`); the same token after the colon is read only as a legacy position and only in a plan whose heading labels ascend in document order, so the prefix position is the only one to author. **The visible label is the identifier**: in a plan whose headings are `### Step 0: Preflight` and `### Step 1: Implement`, the dependent step is written `### Step 2 (depends: 1): Verify`. Writing `(depends: 2)` on `### Step 2` is not an error but it is meaningless — it names the step itself, which cannot be its own prerequisite, so it resolves to the immediately preceding step exactly as leaving the annotation off would. A plan that numbers its headings as anything other than an exact `0..n-1` (or legacy exact `1..n`) sequence cannot be read this way, so a token-bearing annotation in such a plan is refused before projection rather than silently pointing at the wrong step. Negative, duplicate, out-of-range, self/forward, cyclic, malformed, and unreadable-numbering (`ambiguous-labels`) values are all rejected before projection with the offending step and token; the Markdown `0` token is legal in a document numbered from `0` (it names Preflight) and refuses only in a legacy document numbered from `1`. JSON step `depends` values remain 0-based document indices. An explicit empty list (`### Step 3 (depends:): Title` or `json-steps` `"depends": []`) means the step has no dependencies and can be scheduled as an independent root. An absent annotation/key is different: it remains the legacy previous-step dependency, so an unannotated plan is fully sequential regardless of `mode`. Annotate **conservatively**: only mark a step independent when it genuinely does not read or modify the prior step's output, or heavily-overlapping "independent" steps will loop integrate→conflict→rework until the budget exhausts.

#### `step-review` node & rework edges

`step-review` (`{ type: "plan" | "code", model? }`, legal only inside a foreach template) runs the reviewer against the current instance's step and maps the verdict to outcome edges: `outcome:approve` (marks the step done), `outcome:revise` (typically a rework edge — revise in place, no reset), `outcome:rethink` (a rework edge whose traversal first triggers reset-to-baseline: git reset + session rewind + step→pending), `outcome:unavailable` (transient unavailability retries within its bounded budget before routing; deterministic unavailability routes immediately). The validator requires `approve` and `revise` routed; `rethink` defaults to the revise target with reset semantics. Verdict authority is single-writer — review nodes inside `split` branches are advisory-only.

`rework` edges (`edge.kind: "rework"`) are the **only legal cycles**: a loop-back within one foreach instance, bounded by `maxReworkCycles`. Exhaustion emits `outcome:rework-exhausted` (validator requires it routed — escalation, hold, or failure; defaults to failure). Non-rework cycles still throw.

#### `code` node — sandboxed TypeScript

`code` (`{ source, timeoutMs? }`, default 30s, cap 300s) runs inline TypeScript (compiled with esbuild, executed in a timeout-bounded child process with cwd = the task worktree) for logic no built-in node covers. The script default-exports `async (ctx) => result` where `ctx = { task, steps, customFields, context, artifacts: { read(key) }, instance? }` (`instance` present inside a foreach template). The returned `{ outcome?, value?, contextPatch?, customFields? }` routes `outcome:<value>` edges, merges `contextPatch` into walk context, and writes `customFields` through the validated field authority. It gets **no store handle**, cannot write the step list, and a throw/timeout/non-zero exit becomes an audited `failure`. Source compile errors are rejected at save time (a dashboard 400 listing the failing node ids). It runs at the same trust tier as existing project-local script steps.

#### `notify` node — workflow-authored notifications

`notify` (`{ event, title?, message? }`) dispatches a notification through Fusion's active notification service and then always continues on the normal success path. `event` may be one of the standard notification events (for example `in-review`, `merged`, or `failed`), the built-in workflow-authored event `workflow-notify`, or a provider-specific custom event string. `title` and `message` are optional templates; the engine interpolates `{{taskTitle}}`, `{{taskId}}`, `{{workflowName}}`, and `{{context:key}}` from the workflow walk context.

Notification delivery is intentionally best-effort: a missing/unconfigured notification service, an empty `event`, or a provider delivery failure is logged/audited but does not fail the workflow node. Providers receive the rendered title/message in notification metadata so ntfy and webhook notifications can show workflow-specific copy. `workflow-notify` is **not** part of the default ntfy event allowlist; add it to `ntfyEvents` or the provider `events` filter when you want workflow-authored notifications delivered.

#### `ask-user` node — chat reach-out (FN-7579)

`ask-user` (`{ question? }`) reaches out to the user from inside a running task: it parks the task with `status: "awaiting-user-input"`, `paused: true`, and `pausedReason` carrying a `workflow-input:<nodeId>@<pauseEpochMs>: <question>` marker; the question surfaces in the task chat/detail (and via the `planning-awaiting-input` notification). Once the user replies (a steering comment at/after the pause watermark) and unpauses the task, the node resumes, clears its marker, and publishes the answer downstream at context key `input:<nodeId>` (readable by, for example, a downstream `exit-gate`'s condition). `question` falls back to `config.prompt`, then the shared default string ("This workflow is waiting for your input.") when both are omitted.

`ask-user` is a first-class, discoverable promotion of plumbing that already existed: a `prompt` node with `config.awaitInput: true` pauses/resumes identically (`runAwaitInputNode`). That shape remains a **fully supported back-compat alias** — existing workflows using it are unaffected — `ask-user` is simply the dedicated palette entry and IR node kind for new authoring.

#### `exit-gate` node — early workflow termination (FN-7579)

`exit-gate` (`{ condition? }`) lets a workflow route directly to the terminal `end` node instead of always walking the full graph. It is validated to always have a (transitive, non-rework) path to `end` so it can never strand the graph, but it is **not** itself an `end` node — only a router onto one.

With no `condition`, an exit-gate always exits (`outcome:exit`). With a `condition` (the same shape as a `loop` node's `exitWhen`: `{ type: "output-contains", nodeId?, value }` or `{ type: "output-matches", nodeId?, pattern, flags? }`), the gate reads `context["input:<nodeId>"]` — the same key an `ask-user` node's answer is published under — and exits (`outcome:exit`) when it matches, or falls through (`outcome:continue`) otherwise. Route `outcome:exit` to `end` and `outcome:continue` back into the loop (or onward) as needed. A malformed condition (bad regex, missing referenced value) degrades to "no match" rather than throwing.

#### Brainstorming / chat reach-out composition

Compose `ask-user` + `exit-gate` for a brainstorming phase that loops until the user approves, then proceeds:

```
start → ask (ask-user: "Anything to refine?")
     → exit (exit-gate: condition { type: "output-contains", nodeId: "ask", value: "looks good" })
         ── outcome:exit ──→ end   (or onward into the normal plan/execute path)
         ── outcome:continue ──→ ask   (rework edge back to the ask-user node; mark the ask-user
                                       node `config.reworkRegion: true` and the edge `kind: "rework"`,
                                       mirroring the top-level rework-region convention U6 uses for
                                       the PR review loop)
```

Each turn, the user is asked to refine; once they reply "looks good" (or whatever the condition matches), the exit-gate routes the task out of the brainstorm loop. The former `builtin:brainstorming` composition (FN-7584) is deprecated and hidden from new workflow selection, but remains resolvable for tasks that already use it. Its `ask-user` → refine prompt → `exit-gate`-on-approval shape can be copied into a custom workflow's IR via `fn_workflow_create`/`fn_workflow_update` when you need this behavior or a different downstream pipeline than the standard coding one.

#### Workflow-defined custom task fields

Workflows declare typed task fields via IR `fields: [{ id, name, type, required?, default?, options?, render? }]` (`type ∈ string | text | number | boolean | enum | multi-enum | date | url`; `options` for enum kinds; `render.placement ∈ card | detail | detail-section`, `render.widget`, `render.badge`). Values live in `tasks.customFields` and are validated through a single store authority (`updateTaskCustomFields`) with typed rejections (offending `fieldId` + `code`). Editing or switching a workflow **orphans** (never destroys) values for removed/incompatible fields — orphans are retained and shown under a detail disclosure. The task UI renders the schema dynamically (detail-form widgets by type, up to 3 card badges by placement). Agents read/write fields via `fn_task_update`'s `custom_fields` patch; authors set them via `fn_workflow_create/update`. Field values are surfaced in task/session context.

#### Workflow-declared optional steps (`optional-group` nodes)

<!--
FNXC:WorkflowOptionalGroup 2026-06-26-15:00:
FN-7039 retired the declaration-based optional-steps model (`WorkflowOptionalStep` / the `optionalSteps` IR field). Optional quality gates are now first-class graph `optional-group` NODES; per-task persisted selections reuse `enabledWorkflowSteps` keyed by the group NODE ID (not a template id). Docs must describe the node model, not the deleted declaration facet.

FNXC:FastOptionalSteps 2026-06-30-09:18:
Default-on optional groups apply only when `enabledWorkflowSteps` is omitted. An explicit persisted empty array means the operator disabled all optional groups (for example by selecting Fast during task creation), while explicit ids on a Fast task still run because manual selection is stronger than the fast default.

FNXC:FastOptionalSteps 2026-06-30-10:48:
Fast creation surfaces submit explicit `enabledWorkflowSteps: []` even before optional-step metadata loads, so asynchronous dropdown loading cannot accidentally turn default-on gates back on.
-->

Optional quality gates are authored directly in the workflow graph as `optional-group` **nodes**. An `optional-group` node is a container (mirroring `foreach`/`loop`) whose `template` subgraph the executor runs **once per enabled graph attempt**, and passes through (skips) when disabled. The template contains no internal iteration or rework edges (`validateOptionalGroup` rejects them), but the outer graph may re-enter the group for pre-merge fix/re-review remediation governed by `maxRevisions`.

Node config (`WorkflowOptionalGroupConfig`): `{ name?, defaultOn?, reviewKind?, blockingSeverity?: "any" | "low" | "medium" | "high" | "critical", maxRevisions?: number | "unbounded", phase?: "pre-merge" | "post-merge", evidence?: { kind: PostMergeEvidenceKind }, requiresCiRepository?: boolean, template: { nodes, edges } }`.

<!--
FNXC:PostMergeEvidenceContract 2026-11-06-05:21 (RUFU-464):
The inner `kind` is REQUIRED, not optional, and this line used to say `kind?`. That matched neither the shipped
type nor runtime: `parseWorkflowIr` refuses an `evidence` object whose `kind` is missing or unrecognised, and
no producer ever writes a bare `evidence: {}` (the workflow editor deletes the whole key on "Inherit", and the
built-in materializer emits `{ kind }`). An author who needs the inherited behaviour omits `evidence` entirely.
-->

#### Review blocking severity

A direct top-level `prompt`, `gate`, or `script` review node may declare `config.reviewKind: "plan" | "code"` and `config.blockingSeverity`. Review `optional-group` nodes may declare the same pair; their valid threshold is inherited by every review template node while the group retains the single durable review result identity. The accepted threshold values are `"any"`, `"low"`, `"medium"`, `"high"`, and `"critical"`.

`blockingSeverity` is rejected when malformed, placed on an unsupported node, placed in a nested template, or declared without a matching direct `reviewKind`; it is never silently ignored. For a matching review lane, precedence is: an explicitly stored workflow setting (`planReviewBlockingSeverity` or `codeReviewBlockingSeverity`), the node or optional-group threshold, that setting's declaration default, then the built-in plan/code fallback. A declaration default does not override an authored lane threshold.

- `defaultOn` contributes to the runtime/display effective enable set only when the task has no persisted `enabledWorkflowSteps` array; operators can still toggle persisted selections when creating or editing tasks.
- `maxRevisions` optionally overrides the workflow/project `maxPostReviewFixes` budget for this one optional group's pre-merge fix → re-review loop. Use a non-negative integer for a bounded number of automatic fix passes, `0` to disable automatic fixes for that step, or `"unbounded"` to keep cycling until the step returns `APPROVE` / `APPROVE_WITH_NOTES`. When omitted, generic optional gates keep the global `maxPostReviewFixes` behavior. Built-in Plan Review remains unbounded behind its separate replan cap; standard built-in Code Review defaults to three remediation rounds and Compound Engineering authors a two-pass cap.
- `phase` defaults to `"pre-merge"` (the prior, only behavior). `"post-merge"` marks a group the executor runs after a successful merge (see [Execution Phases](#execution-phases)). An enabled pre-merge group with no result blocks the merge door as well as pending or failed results. The built-in Plan Review, Code Review, and Browser Verification groups declare no phase, so they count as pre-merge.
- **Durable gate authority and Retry:** routing and timeline messages use the result durably persisted for a required pre-merge gate, not an optimistic in-memory review outcome. A rejected, failed, or unavailable persistence holds the gate in place without fabricating a `REVISE` verdict. Retry in a review column clears only failed or pending required earlier-stage gate evidence to request its in-place rerun; merge remains blocked until a fresh approval is recorded.
- Persisted enable state lives on the per-task `enabledWorkflowSteps` array, keyed by the **group node id** (for example `browser-verification`, `code-review`). For execution, Fusion treats a group as enabled when `enabledWorkflowSteps` is present and includes the group id; if the field is omitted, Fusion falls back to the workflow node's `defaultOn: true`. An explicit empty array disables every optional group and prevents default-on gates from reappearing.
- **Current pre-merge approval:** an enabled Code Review gate permits merge only with a `passed` result carrying an explicit `APPROVE` or `APPROVE_WITH_NOTES` verdict, or a `skipped` result with the audited FN-7720 bypass metadata. A not-executed result satisfies a required pre-merge gate only when the gate is neither code-domain nor plan-domain; it can never satisfy Code Review or Plan Review. A `REVISE` blocks only when it carries at least one open actionable finding; finding-less and all-resolved revisions are recorded as `APPROVE_WITH_NOTES`. Remediation-archived results are not approvals: a carrier left by a remediation archive (`skipped` + `remediationArchivedAt`, RUFU-178) classifies as **missing**, so the merge door reports the deferrable "enabled pre-merge workflow steps that never ran" blocker and the FN-9243 in-place re-seed re-RUNS the gate instead of the card sitting unsatisfiable forever. An archived carrier that carries the audited FN-7720 bypass metadata (`bypassedBy`) stays approved-for-merge, and an archived carrier released by arbitration keeps its `not-approved` outcome. A disabled optional group is not a required gate. Diff-domain reviews must match the content being merged: singular tasks use the current diff fingerprint, while workspace tasks require confirmed per-repository `repositoryScope.reviewEvidence` for each modified in-scope repository. A matching plan-review fingerprint proves the plan text, not source diff content, and is never cross-compared with a diff fingerprint. A current workspace `reviewRemediation` record is blocking only when it identifies open findings. Missing approval clears by rerunning the gate, a failed review can be released through the audited bypass, stale content clears through a fresh review, and unavailable content proof blocks until the gate records new evidence.
- **The not-run refusal is a two-class explanation, not one sentence (RUFU-908):** "enabled pre-merge workflow steps that never ran" now covers two distinguishable facts. A gate that genuinely never ran (`never-ran`) is refused and re-seeded exactly as before, byte for byte. A gate whose completion record a reopen move DESTROYED (`evidence-wiped`, witnessed by the move seam under `sourceMetadata["gate-evidence-wiped"]`) is refused by the same unchanged door, but the stall sentence, the withheld-repair notice, the re-seed History lines and the park-repair audit rows name the destroyed evidence and its owning node, and the remedies are the same two in every case: a re-run of the gate, or the FN-7720 audited bypass. No reviewer verdict is ever fabricated and no refusal reason changed.
- **Failed-gate rows are scoped to the gates the card actually requires (RUFU-1071):** the door's failed/pending row scan reads only rows whose gate is in the card's own resolved required-gate identity, the same identity the approval side resolves. A `failed` or `pending` row left behind by a gate the card no longer requires — a deselected optional Plan Review group being the shipped shape — no longer refuses the merge, and `reconcile-orphaned-pre-merge-gate-rows` retires such a row by stamping `supersededAt` (retired rows are skipped by the scan, and nothing is ever deleted). A row on a **required** gate keeps blocking exactly as before, an operator `bypassedBy` waiver and a `remediationArchivedAt` carrier are never touched, and a required identity that resolves to **no gate at all** keeps result-only admission rather than retiring every row the card carries. RUFU-1198 closed the residual identity-blind surfaces the same way: a retired (`supersededAt`) row is never a bypass target, an explicit `enabledWorkflowSteps` list that omits a failed row's gate withholds that row from the bypass offer (never from a live gate's own refusal), and the re-arm and PR-merge doors now forward the resolved identity too. See `docs/architecture.md` → "A gate row the card no longer requires cannot hold its merge".
- **A review-lane card with no queue row is re-enqueued, not left standing (RUFU-1071):** arriving in a review lane without the normal completion handoff leaves a card with no `merge_queue` row and no live merge session, so no merge is ever attempted and nothing reports it. `reconcile-review-lane-merge-queue-gap` re-enqueues it once the card has been resident past a code-owned 30-minute window and its door answers clear or the "enabled pre-merge workflow steps that never ran" refusal, bounded to three re-enqueues per card in its own `sourceMetadata`. Withheld cases name themselves (`auto-merge-off`, `merge-owned`, `operator-held`, `awaiting-approval`, `status-held`, `not-aged`, `blocker-not-admissible`, `re-enqueue-exhausted`) in an audit row and one History line each; the sweep never moves the card, clears a pause, or burns a merge-retry budget.
- **Verdict-less failed gate rows re-run automatically (RUFU-217):** a required pre-merge gate whose latest result is literally `status: "failed"` with **no authored verdict** is a plumbing failure, not a reviewer opinion. One structural classifier in core (`isVerdictLessFailedGateRow` / `findVerdictLessFailedRequiredGates`) names that row shape — no blocker-prose parsing, no notes matching — and FN-9243's in-place advisory-locked re-seed admits it: re-seeded at the gate's own node, judged fresh by the real gate, no backward move, no invented verdict. Re-runs are bounded per (task, gate) by `MAX_VERDICTLESS_GATE_RERUN_ATTEMPTS` (3), counted from durable `[verdictless-gate-rerun] gate '<id>'` task-log markers **read from the durable row** — a board read is a projection and answers `log: []` for a card whose log holds every strike, so trusting it (RUFU-452) made the counter permanently report zero strikes and re-seed a dead gate forever; the count spans the **retained** activity window — the durable task log keeps only its newest 1,000 entries (`DEFAULT_TASK_ACTIVITY_LOG_ENTRY_LIMIT`), so extreme log churn can retire an old marker and earn one further re-run; a rejected durable read also seeds nothing rather than counting zero, and a missing row on the real store is a throw (`TaskNotFoundError`, or `TaskDeletedError` for a soft-deleted card) that takes that same fail-closed path instead of counting zero; at exhausted budget the merge door stays shut, the stall repetition accumulates, and the deadlock disposition parks the card with a reason naming the gate for operator action. **The budget is scoped to a review episode, not to the card's lifetime (RUFU-707):** an operator restart that discharges the gate (`POST /tasks/:id/retry` → stage restart) appends a durable `[verdictless-gate-episode] gate '<id>'` marker per discarded gate and strikes are counted only from the newest one, so the operator's own repair re-arms a fresh bounded window instead of confronting a permanent refusal — the same episode pattern FN-1711 established for the review revision budget. No automatic lane may write that marker, so an unattended crash loop is still stopped after three real runs. Authored non-approvals are **never** auto-rerun: a `failed` row carrying a verdict (e.g. `REVISE`) belongs to the remediation lane, `pending` rows stay FN-8492's, `advisory_failure` keeps its own status semantics, and nothing in this path writes a verdict — the merge door's refusal text and FN-180's positive-approval contract stay byte-identical.
- **A gate slot held by an unowned continuation is bounded the same way (RUFU-490):** these lanes also refuse to re-seed while another workflow work item holds the card's single active-continuation slot, and until now that refusal (`active-continuation`) was re-written on **every** engine poll — measured 55 identical History lines in 15 minutes on one card (GEDA-1081, 2026-11-11), which rotated the card's 1,000-entry activity log and spent the verdict-less budget counted from those same rows. The lane keeps a second durable ledger beside the verdictless one: `MAX_CONTINUATION_HOLD_GATE_RERUN_ATTEMPTS` (3) strikes per gate, counted as **distinct holder keys** (the continuation id, or `node:<nodeId>:<state>` when the id is missing) inside the newest episode, so a fourth consecutive refusal answers `continuation-hold-budget-exhausted` **before** attempting the optimistic-concurrency write that the same fence would refuse. A holder that is clearly being served costs nothing: a live lease, a `waitReason`, a future `retryAfterAt`/`retryAt`, a `deferredSince`, or a row clock younger than `CONTINUATION_HOLD_GATE_PATIENCE_MS` (30 minutes) is an **owned** wait, so it writes no strike and at most one `[continuation-hold-gate-patience]` line per `(gate, holder)`. The predicate is a whitelist of owned, never a blacklist of abandoned: a rejected ledger read counts as **spent**, never as zero strikes, because zero on an unreadable ledger is the storm again. Operator **Retry** re-arms the ledger for exactly the discarded gates whose ledgers held lines (`[continuation-hold-gate-episode] gate '<id>'`, written by the restart route only), so the exhaustion line's instruction — retry the card, or run the gate by hand — is actionable rather than a permanent refusal. The reason stays distinct from `rerun-budget-exhausted` in every consumer: that counts deaths of the gate, this counts holders that never let it run. **What the holder itself may still answer with (RUFU-1222 clause 6):** the `active-continuation` refusal is a claim about a lease, so a holder whose lease is *proven* dead no longer refuses at all. Both in-transaction idle re-checks (`seedStrandedPlanReviewContinuation`, `seedWorkspaceCodeReviewContinuationIfIdle`) partition their predecessors with the same decision the armed read uses, and the seeder that learns a holder was dead dispositiones that row (`failed`, `last_error` = the read's own exclusion token) inside its own transaction so the successor insert satisfies the one-active-continuation index. The whitelist above stays a whitelist — a row with no expiry, a blank owner, a corrupt expiry, or a card with no lease question asked at all keeps refusing exactly as before — so this narrows who may be called dead, never widens who may be called alive. A recovery lane that reaches the fence lease-aware is recorded in the seed's `retiredUnclaimedCount`, and the re-seed History line it produces is the same `re-seeded at ...` sentence, not a new one.
- **Current pre-merge approval:** an enabled Code Review gate permits merge only with a `passed` result carrying an explicit `APPROVE` or `APPROVE_WITH_NOTES` verdict, or a `skipped` result with the audited FN-7720 bypass metadata. A not-executed result satisfies a required pre-merge gate only when the gate is neither code-domain nor plan-domain; it can never satisfy Code Review or Plan Review. A `REVISE` blocks only when it carries at least one open actionable finding; finding-less and all-resolved revisions are recorded as `APPROVE_WITH_NOTES`. Remediation-archived results are not approvals. A disabled optional group is not a required gate. Diff-domain reviews must match the content being merged: singular tasks use the current diff fingerprint, while workspace tasks require confirmed per-repository `repositoryScope.reviewEvidence` for each modified in-scope repository. A matching plan-review fingerprint proves the plan text, not source diff content, and is never cross-compared with a diff fingerprint. A current workspace `reviewRemediation` record is blocking only when it identifies open findings. Missing approval clears by rerunning the gate, a failed review can be released through the audited bypass, stale content clears through a fresh review, and unavailable content proof blocks until the gate records new evidence.
- **Shared admission and Workflow Results:** Workflow Results and every merge door read one current required-gate decision from the selected workflow and durable top-level result carrier. The display does not count historical `priorAttempts` as current approval. When a gate cannot count, the screen names its gate ID and reason (`missing`, `not-approved`, `stale-content`, or `unprovable-content`) instead of reporting a completed raw result as passed. A successful retry therefore becomes eligible immediately when its durable current row qualifies; an externally merged pull request then uses graph-native closeout without resetting or bypassing the gate.
- **One admission authority answers "is this gate released for THIS content" (RUFU-604):** `evaluateGateRelease` in `packages/core/src/merge/pre-merge-approval.ts` is that single answer, and a required gate may never report satisfied on evidence the merge door refuses. `isGateReleased` (graph resume placement) consumes the same decision; when a caller cannot measure content it consumes the card's recorded refusal instead of falling back to the row's status. Content-bound gates (Code Review and any diff-domain review) count as released only with a `passed` + approved-verdict row whose recorded content identity matches the content being carried — or an audited operator waiver; a row whose reviewed commit is no longer contained in the branch tip has diverged content, and a row naming no reviewed commit proves nothing about any content. Graph entry therefore asks the door's own content question BEFORE placing a resumed run, so a re-entry that would only re-earn the same refusal never runs, and a `succeeded` re-entry requires that the refused gate's evidence row identity actually moved. See [Architecture → Gate release and content validity](architecture.md#invariant-gate-release-and-content-validity-answer-to-one-admission-authority-rufu-604).
- **A refused gate is a readable record on the card, not just a log line (RUFU-604):** every merge-lane refusal — the merge door, the graph's refused re-entry, a bounded-merge re-entry, a workspace refusal, and a re-seed the recovery sweep refused — authors `sourceMetadata.mergeLaneDecline` first: a closed reason code (`gate-not-approved`, `stale-content`, `history-diverged`, `unprovable-content`, `waiver-unverified`, `revision-budget-zero-or-invalid`, `revision-budget-exhausted`, `reroute-declined`), the gate it refused when the lane could name one, the evidence row it refused, and the instant. The record stays open only while that row is still the gate's newest, so a fresh review retires it without any lane remembering to; a card with no recorded refusal prints nothing anywhere. The stall chip and detail banner show the code and the engine's remedy instead of the generic "open the Review tab" pointer, `fn task show` prints a `Merge decline:` line, and one mailbox notice goes out per episode rather than per retry pass. The refusal is never a new stall code: it is the reason an existing `merge-blocker` was reached.
- **An automatically waived Code Review gate is satisfied for the review lane too (RUFU-872):** the gate's OTHER readers — the reviewer wake and the review-dispatch sweep — count the same four durable facts the merge door does, and no fifth: a `passed` row, an authored `failed`/`advisory_failure` review outcome, an operator's audited `bypassedBy` waiver, or a store-receipt-verified `automatedStaleCallbackWaiver` on a `skipped` row whose gate the merge authority approves over current content. That last fact is the one the lane could not previously see. They ask, they do not judge: one engine-side resolver (`packages/engine/src/workflows/review-gate-parity.ts`) assembles the same admission context the merge pump does, calls the receipt-verified `hasValidStaleReviewCallbackWaiver`, and then takes the `approved` answer that `evaluatePreMergeApprovals` gives over the card's CURRENT content. The carrier field on the row is a claim, never evidence: a card with no matching receipt row, a receipt in `state: "revoked"`, a carrier whose attempt identity drifted or was copied onto a newer attempt, a card whose auto-merge is off or that carries an open review finding, a workspace card, and above all a card whose content cannot be captured (`git-diff-too-large`, `git-diff-failed`, a reclaimed worktree) all stay review candidates exactly as before. Nothing was bounded or deadline-bound on that last class: the diff-base chain behind it never closes by itself, so a retry cap would leave the card unreleasable, and the review lane is the one authority still able to rescue it. When the merge authority cannot be consulted at all — an unreadable settings row, an unresolvable workflow, a failed capture — the answer is "not satisfied", which is the pre-existing behavior and never a silent release.
- **Gate-resolution provenance:** merge doors assert default-on pre-merge groups only when their store can read task workflow selection. A store with no selection reader keeps legacy result-only semantics; a reader that reports no selection resolves the default workflow for that task; and a selection-read failure refuses the merge rather than guessing.

### Not-executed checks

A check that never starts is stored with `status: "skipped"` and a fixed `notRunReason`: `not-configured` when no test or build command exists, `tooling-unavailable` when a required tool such as `agent-browser` is unavailable, `execution-mode-skip` when fast mode deliberately omits the check, `repository-context-unresolved` when a workspace gate cannot resolve its task-owned repository context, `ci-repository-unresolved` when a post-merge gate's text names a CI evidence repository (`{{ciRepo}}`) that the project has not configured, or `step-execution-incomplete` when a pre-merge content-review gate (Code Review) is withheld because the card's own step-execute ledger still has a non-terminal expected instance — the reviewer was never called, and the merge boundary will refuse the merge until the ledger completes (RUFU-905). Dashboard progress, Workflow results, and agent activity present this state as **Not executed** with its reason, and count it as completed without painting it as passed.

<!--
FNXC:ReviewGateImplementationAdmission 2026-12-10-03:00 (RUFU-905):
The admission invariant and its honest-but-not-permissive row shape, documented next to the enumeration the
seventh reason joins.
-->
**RUFU-905 — a pre-merge content review is admitted only against a finished implementation ledger.** The optional-group code-review node (pre-merge, `reviewKind: "code"`) is withheld before dispatch whenever the card's own step-execute ledger still carries a non-terminal expected instance (`pending`, `in-progress`, or `rework`). The gate asks the merge door's own proof helper (`evaluateForeachMergeProof`, reached through `evaluatePreMergeReviewGateImplementationAdmission` in `packages/engine/src/executor/evaluate-workflow-merge-boundary.ts`), so admission and the merge boundary answer from one computation and can never disagree: noCommitsExpected cards, skip-bypass-tainted cards, unresolvable IR (fail-open), and the persisted `pinnedStepCount` widening all behave exactly as they do at the boundary. On refusal the executor writes one terminal `skipped` row carrying `notRunReason: "step-execution-incomplete"` and names the missing instance ids on the card's History line, then traverses the SUCCESS edge — it never fabricates a failure and never parks the graph.

**The withheld row is honest, not permissive.** Counting the gate as completed is true only of the review's own dispatch: the merge boundary is untouched, still refuses the merge over the same non-terminal ledger with the same sentence, and still terminalizes the card as failed until the implementation ledger completes. Nothing about the withhold shortens the proof the merge door demands — RUFU-473 measured the cost of dispatching the reviewer anyway (a real Code Review model run, an `APPROVE_WITH_NOTES` row, and a terminalization 39 seconds later), and the fix removes the wasted dispatch without laundering the card toward done. The withhold emits one bounded `task:review-gate-withheld` run-audit row (documented in `docs/run-audit.md`), so a sustained withhold is countable without reading card prose.

A never-started check is not the only refusal that keeps a fixed-enum cause: a content-binding review refused before it starts records the `review-input-unprovable` failure value plus the `reviewInputProofReason` enum on its result row (see "Content-binding review proof" above). Both vocabularies are closed, both are labelled by the Workflow tab, and neither changes a gate decision — the reason fields are evidence, not routing.

For a check the flow does not still owe, the graph follows the success edge and no operator action is required. Recorders deliberately do not write this discriminator for the `plan-review` group: Plan Review satisfaction is fail-closed on skipped rows, and writing one would create a blocking hold rather than an automatic continuation. This exclusion does not allow an unexecuted Plan Review to satisfy merge approval; both plan-domain and code-domain gates still require their existing positive evidence.

<!--
FNXC:PostMergeCiRepository 2026-10-11-04:12 (RUFU-375, Code Review finding P0):
"No operator action required" is true of a not-executed check nothing still owes. It stopped being the whole truth
for a required POST-merge evidence gate: that row is written by a refusal this build caused, on a card the merge
seam already confirmed landed, and judging it as a decision the card had lost made the card permanently
unsatisfiable — RUFU-348 measured twelve such cards waiting until named humans waived them one at a time. The row
is now judged as the absence it records, which is what makes the refusal's own remedy work.
-->

<!--
FNXC:PostMergeNotRunDisposition 2026-11-23-07:18 (RUFU-945):
The paragraph below names the second half of the same fact. RUFU-375 made the MERGE DOOR judge an honest
not-run row as an absence, but the graph run that WRITES that row kept its own stricter arithmetic — a required
post-merge gate demands an APPROVE, and a refusal-to-start never carries one — so the card's History said
`[post-merge] Workflow step failed: Post-merge verification` while this page promised the named cause. RUFU-348
(Done, 2026-11-10) and RUFU-705 (2026-11-23) are the two measured sightings. The executor now asks the same core
predicate this page already describes, so the History line, the durable row, and the merge door state one fact.
-->

**A not-run row on a required post-merge evidence gate is an absence, not a lost decision.** The ladder that judges a gate with no result at all judges it: the card counts as still owed (`missing`), the blocker reads "has not reported" rather than "is not approved", and the bounded post-merge re-seed lane (three attempts, `merge/post-merge-gate-reseed.ts`) may admit it again — so filling in the missing setting and pressing Retry actually moves the card instead of re-recording the same refusal. The exemptions stay exemptions: a workspace-shaped card and a board with no evidence reporter are not applicable, and a not-run row a human already waived (`bypassedBy`) or that a remediation archive left behind (`remediationArchivedAt`) is never re-run over.

**A re-seed refusal that never terminates is escalated, not repeated forever** (RUFU-1442). Some refusals of that lane are non-terminal by design - `task-state-changed` among them - and charge no dispatch budget, so the finalization lane's transient-defer shape could repeat the same refusal across engine restarts with no operator artifact. Once one unchanged refusal signature has recorded six times on the card's durable episode (about 1.5 hours at the 15-minute refresh floor), the same bounded operator handoff the terminal arm uses fires - one mailbox row per cooldown window plus one History line naming the escalation - while the deferral itself stays byte-identical below the count. A changed refusal signature restarts the count. Details: `docs/run-audit.md` - "Aged verification requests and the finalize refusal escalation bound".

**The graph's own report says the same thing.** The card's History line for such a row is `[post-merge] Workflow step not executed: <gate>` with the named cause, not `[post-merge] Workflow step failed: <gate>`, and the graph run does not fail over it. That disposition is decided by the same core predicate above (`isNotRunPostMergeEvidence`), which the executor now asks instead of re-deriving its own rule: a required post-merge gate demands an approval verdict, and a row written by a refusal to start can never carry one, so an executor-side demand for APPROVE turns an honest absence into a manufactured failure. The gate is still owed — the run's deferred crossing into the completion column still requires a `passed` row with an authoritative approval, and the merge door still refuses — so nothing is laundered, only the accusation changes. Rows that did report keep their exact disposition: a `REVISE`, a `failed`, a `passed` without approval, an operator `bypassedBy` waiver, and an FN-295 `remediationArchivedAt` carrier all still block, and a refused terminal write still parks as `gate-persistence-unavailable`.

**A waiver is offered for exactly the gates it can discharge.** Four gate shapes are waivable, and each gets its own copy so the click states what it does: a pre-merge gate whose latest row `failed`, a required pre-merge gate with no row at all, a required post-merge gate that never ran, and a post-merge gate whose carrier is `skipped` with no verdict (the row a CI reporter was supposed to fill and never did). Which of the four a card carries is decided once — by the shared resolver `deriveReviewBypassTarget` in `@fusion/core` — and every surface asks that same decision for both directions: the operator `fn_task_bypass_review` tool, the card's Review menu and its overflow action, and the `POST /api/tasks/<id>/bypass-review` route behind them. Offer and acceptance therefore cannot disagree: a gate the board offers to waive is a gate the store will accept a waiver for, and a gate no waiver can discharge is never offered. A pre-merge waiver stays unable to waive a post-merge gate and the reverse; the copy never claims a *failed* step when the step merely never reported. When none of the four applies, the card says why instead of going quiet: the refusal class and its sentence are documented in "Review bypass capability signal" in `docs/task-management.md` (RUFU-583).

An accepted waiver rewrites that one carrier row in place — `skipped` plus `bypassedBy`/`bypassedAt`/`bypassReason` and the `bypassedFrom*` provenance of what it replaced — and appends nothing. A required gate keeps exactly one current row, so waiving the same gate twice replaces the earlier waiver instead of stacking a second approval-shaped row beside it, and the Workflow Results tab labels that row **Waived by <actor>** rather than showing the generic not-run sentence. A waiver records no reviewer verdict and fabricates no content fingerprint; it is an operator discharge, visible as one.

Built-in optional gates ship as inlined IR builders, not as a template catalog:

- `builtin:coding` carries the `browser-verification` optional-group node (`builtin-browser-verification-group.ts`), default-off, so browser verification runs only for tasks whose `enabledWorkflowSteps` includes `browser-verification`.
- `builtin:coding` and `builtin:stepwise-coding` carry the `plan-review` optional-group node (`builtin-plan-review-group.ts`), default-on, before `parse-steps` so the plan can be reviewed before execution begins even when a task has not persisted explicit optional-step ids.
- The `code-review` optional-group node (`builtin-code-review-group.ts`) is the inlined default-on code-review gate. On default `builtin:coding`, this is the only final review surface before merge; it is effective by default even when no explicit optional-step ids are stored. On `builtin:stepwise-coding`, it remains a post-foreach optional final review gate before the workflow's final review seam.
- Plan Review revisions retain their authored replan policy and operator approval cap. Code Review open findings become named remediation work, and finding-less feedback yields the deterministic fallback Fix step described below, so a `REVISE` never blocks merely because usable fix steps were absent. Standard Code Review allows three automatic remediation rounds by default; exhaustion enters the existing convergence ladder and ultimately leaves the failed review visibly merge-blocking for audited operator action instead of creating another wave. `planReviewReplanCap` still backstops the unbounded Plan Review default and can park at `awaiting-approval` (reason `plan-review-replan-cap`) for an explicit human decision. These values remain editable for read-only built-ins without duplicating the workflow.
- A workflow (for example compound-engineering) can add a **post-merge** optional-group node via the generic `postMergeOptionalGroupNode(...)` builder (`builtin-post-merge-group.ts`) — e.g. a `document` step that runs after merge.

**RUFU-251 — what consumes the Plan Review revision budget.** While a Plan Review `REVISE` request is live (its latest unsuperseded result row is unsatisfied), that one ceiling pays for every planning turn in the episode, not only for the verdicts Plan Review persists. A planner session that ends without producing a specification update — `PROMPT.md` left identical to its pre-session content, an empty spec, a missing fallback-dispatch settlement boundary, a fallback runtime that was engaged, or a rewritten spec that fails deterministic validation — is a failed session and appends the `Workflow revision key: plan-review` task-log marker, so it consumes a turn of the same `planReviewReplanCap` budget the graph's remediation seam consumes (`packages/engine/src/executor/plan-review-session-failure-budget.ts`). Before this, such a session consumed zero revision budget: it only ever spent the filesystem-recovery counter, which clears itself at exhaustion, so the card rebounded forever and the operator-facing park could never be reached from this path. A `REVISE` whose specification is already complete is the opposite case and is deliberately not charged: a non-empty, unchanged, deterministically valid spec is released back through the normal handoff so **Plan Review itself** re-decides with a real verdict — `APPROVE` continues to execution, `REVISE` advances the ledger toward the same park. Triage never writes, synthesizes, or implies a Plan Review verdict; that is also what makes the bound observable, because every cycle leaves a genuine result row.

When the shared ceiling is reached, the operator-visible outcome is the existing one: the card is parked in place at `awaiting-approval` with reason `plan-review-replan-cap` — no column move, no new reason value, and no card moved out of a terminal lane. Planning discovery excludes `awaiting-approval` rows, and the FN-8923 principal-held and FN-8592 stranded-hold sweeps both refuse it, so the park holds — it is not re-planned behind the operator's back — and it is the same explicit-human-decision state that a Plan Review verdict exhaustion already produces, so the existing replan-cap badge, detail banner, and respecify/Retry surfaces clear it unchanged. A card outside a live `REVISE` episode (first-ever planning, a superseded projection, or a passed row) is charged nothing from this budget and never parks through it; whether such a card is released or rebound is decided by the unchanged-spec predicate below, and only a shape that predicate withholds still terminalizes as failed after `MAX_RECOVERY_RETRIES` filesystem-recovery attempts. `autoMerge: false` and user-paused cards are never force-parked by this path.

<!-- FNXC:PlanReviewUnbilledRound 2026-11-30-07:18 (RUFU-954): the billing rule for a round that changed nothing, its own lapse ceiling, and which authority ends a no-progress loop. -->
**RUFU-954 — a Plan Review round bills only for a plan that changed.** A terminal Plan Review `REVISE` advances the durable `planReviewAttemptCount` only when the plan artifact differs from the artifact of the last comparable Plan Review round in the same episode. An identical artifact costs nothing for its first `MAX_UNCHANGED_PLAN_REVIEW_ROUNDS` rounds, so a card can no longer be talked out of automatic planning by a reviewer that keeps refusing a document nobody rewrote; a different artifact costs exactly one turn, and so does every identical round past that allowance, so the ceiling remains a ceiling. The identity is `computePlanApprovalFingerprint` (`packages/core/src/planner/plan-approval.ts`) over the `PROMPT.md` the reviewer was actually handed, recorded on that round's step row as `planReviewArtifactFingerprint` — an optional field on the existing jsonb step result, so there is **no schema migration**. Reusing the approval digest rather than the spec digest is deliberate: `computeSpecFingerprint` does not strip the deterministically injected `## Original Description` and Frontend UX hygiene sections, so a byte the pipeline itself wrote would spend one of the card's own revision turns. The observable consequence is that trailing-whitespace-only and generated-section-only differences are the same artifact, while a CRLF line-ending difference is a different one and does bill. The identity reaches the row in its OWN field. The in-memory outcome still mirrors the same digest into `reviewInputFingerprint` — that mirror is the key `findReusableReviewResult` compares, and dropping it degrades Plan Review's "one dispatch for identical authoritative input" contract into "never reuse" (measured: 2 assertions in `review-unchanged-tree-loop.test.ts` go red on the removal) — but the **durable** row never carries it there, because both step-row writers (`workflows/workflow-graph-executor.ts:1614`, `:3065`) persist `reviewInputFingerprint` only under `requiresContentReviewProof`, which is `workflowStepId === "code-review" || reviewKind === "code"` and therefore false for every plan-domain gate. That gate, not the absence of an in-memory value, is what keeps the three consumers of the content proof honest: `bindsContent`, the stale-content review reroute, and the remediation-claim episode digest (a stored witness space RUFU-850 F3 already refused to widen) all read the row. `plan-review-row-carries-no-content-proof.test.ts` pins exactly that boundary, with a code-review control so a green run cannot be a writer that persists nothing.

The biller does not compare against the row it is handed. At the terminal write that row is the `pending` lease stamped at node entry, which carries the count forward but holds no verdict and no artifact, so `nextPlanReviewAttemptCount` resolves its predecessor from `priorAttempts` — the `toSnapshot` history the writer builds when it replaces a terminal row — and treats a missing or unknown predecessor identity as **billable**. Absence of evidence must never read as evidence of equality, or every card whose history predates the field would be handed a free budget. A `supersededAt` boundary resets episode accounting.

**Which authority bounds a no-progress loop.** The unchanged-artifact rule removes a charge, never the ceiling — and after this card the ceiling is reached through the exemption's OWN bound, not through a second ledger. `MAX_UNCHANGED_PLAN_REVIEW_ROUNDS` (= 3) allows at most that many consecutive same-episode rounds over one identical artifact to go unbilled; the next round bills and writes its `attempt N/` marker on both ledgers exactly as it did before this rule, and `currentCount >= effectivePlanReplanCap` then parks the card at a count that really reached the cap. The run length is derived from data that is already durable (`priorAttempts` of the same episode), so the bound adds no persisted counter and nothing to migrate, and it is code-owned rather than a settings key for the reason RUFU-1100 gave: a knob hands the escape hatch back to the loop that cannot self-limit. What it does not catch, stated so nobody re-discovers it: a reviewer that alternates DIFFERENT findings over a plan the planner rewrites every round is billed normally on every round — that is the ordinary capped path.

Both halves of the rule now come from ONE predicate, `isPlanReviewRoundUnbilled` (`packages/engine/src/plan-review-feedback-history.ts`), which the biller and the remediation seam both call, because the defect this card removes is two paths disagreeing about whether a round was charged. The seam composes two ledgers with `Math.max` — the persisted row scalar and the `attempt N/` task-log markers — so an unbilled round must be absent from BOTH, and it therefore writes no `attempt N/` line at all. That is not a loophole: the marker grammar *is* the counter grammar (`countOptionalStepRevisionAttempts` matches `attempt <digits>/` in the action plus the `Workflow revision key:` marker, or the `step: <name>` fallback, in the outcome), exactly as `spec-complete-recycled` is documented in [Run audit](run-audit.md), and a round whose History line names no attempt is invisible to the counter for the same honest reason. The seam deliberately does NOT park at the unchanged-artifact check itself: a park written there reports cap exhaustion at a count below the cap by construction — the cap-park-without-proof-of-consumption class RUFU-850 owns — and would make this seam a second author of `plan-review-replan-cap`. The ceiling comparison is that park's only author, and the seam's own History line for an unbilled round says only what is true: the round ran, the planner got the feedback, and no revision turn was billed. The convergence ladder's repeated-unchanged-input rung is a third, narrower bound and it belongs to Code Review: it keys on the reviewer's own `reviewInputSignature`, which is prose, so a reviewer that rephrases its objection while the plan stands still walks straight past it — and widening that signature is closed off anyway, because its values are stored remediation-claim witnesses that outlive a deploy. This is also not the same defect as RUFU-850, which is that cap's *other* arm — a park written without proof the cap was consumed, plus its dead `planReviewReplanCount` column; the two patch sets are separate and this one carries no migration.

<!-- FNXC:PlannerNoopRelease 2026-11-12-10:18 (RUFU-527): documented release condition, so a reader of this page cannot conclude that a reviewer projection is required to release a finished plan. -->
**RUFU-527 — what an unchanged plan must prove to be released.** An unchanged `PROMPT.md` is one artifact with two opposite readings, and `specReleasableUnchanged` in `packages/engine/src/triage.ts` is the single place that decides which one a card gets. It releases when, and only when, all of these hold for the artifact the planner left behind: the pass changed nothing; no dispatch-shape veto fired (a fallback runtime that was engaged, or a fallback dispatch that never reported its settlement boundary, is a session failure whatever the artifact looks like); the content is non-empty; the one deterministic validator (`validateGeneratedPrompt`: non-empty → `parseStepHeadings` → `detectDanglingTaskDocReferences`, never re-run and never widened per call site) returns no diagnostic; and the text is neither the engine's own seed prompt (`isUnplannedSeedPrompt`) nor a `DUPLICATE:`-only redirect (`isDuplicateRedirectOnlyPrompt`) — the same classifiers `hold-release` and the "Queued to plan" badge use, so triage never creates a state the admission door then refuses. A release is the ordinary handoff (`tryFinalizeExplicitDuplicateMarker` then `finalizeApprovedTask`), so manual plan approval, Plan Review gate ordering, the approved-plan fingerprint, and spec-drift and step-reparse checks all still run; the card gets one History sentence saying the plan released on its own merits.

**RUFU-533 — what evidences the "did not update" verdict.** The sentence `Planner did not update the authoritative PROMPT.md during attempt <id>` may only be computed from the artifact itself. Before RUFU-533 the flag behind that verdict compared the pre-session baseline string against ONE read of `PROMPT.md` taken right after the session closed, so a write landing after that single read was structurally invisible: RUFU-519 was terminalized with the verdict while its `PROMPT.md` had been rewritten 44 s before the verdict was written, and the card sat `failed` with a required `plan-review` gate holding zero rows. The decision now runs through one closed three-state classifier (`classifyPlanArtifactChange` in `packages/engine/src/healing/plan-artifact-change-evidence.ts`), which RE-READS the authoritative file immediately before the verdict is used for any charge, park, retry hop, or attribution: `changed` (normalized fingerprint differs — `computeSpecFingerprint` folds CRLF and trailing newlines, so a whitespace-only difference is never a change) suppresses the verdict and the pass continues on the fresh bytes; `unchanged` preserves the sequence above; and a read failure answers `unreadable` — never `changed` — and the verdict names the unreadable artifact instead of claiming non-update. The suppressed path stays bounded by the existing RUFU-768 reseed ceiling (`PLANNING_RESEED_CYCLE_LIMIT`, audit `task:planning-reseed-cycle`): repeated in-window-changing attempts still terminate at the counted `PLANNING_RESEED_CYCLE_EXHAUSTED:` park, and no new counter, ceiling, or run-audit event was introduced.

What deliberately did not move: a live `REVISE` row is **not** one of those conditions. RUFU-251 had made the release conditional on it, which is correct for a card Plan Review asked to revise and unsatisfiable for every other card — a card whose spec was authored while `workflowStepResults` was still empty has no row to point at, so its planner's correct no-op was charged as a failed dispatch and re-burned until the card was parked `failed` (RUFU-519: 10 dispatches over roughly 6.5 h on a specification that was already complete; RUFU-479 the same shape). The review history now decides only *which ledger* a failure is charged to, never whether the plan is releasable: the `spec-complete-recycled` audit emit and the session-failure charge stay inside the `REVISE`-episode branch, so a no-projection release writes no `task:plan-replan-session-failure-budget` row and consumes no Plan Review turn, and triage still never writes or implies a Plan Review verdict — the gate re-decides with a real verdict after the handoff. A withheld shape (empty, seed-only, redirect-only, structurally invalid, dangling-reference) keeps the ordinary unchanged-spec failure and its one filesystem-recovery burn. Because the exhaustion sentence reports a *shared* counter, the pass that escalates on an already-full counter also gets one History sentence naming that it consumed no new unit and that the reseed ceiling, not that cadence, is what ends the card. See `docs/architecture.md` § Unchanged-spec release predicate and its budget scopes for the full failure-mode table.

Create-time optional-step controls appear in the quick-add action row and the **New Task** dialog inline quick buttons for the active workflow. They resolve the workflow's optional-group nodes (plus plugin-contributed palette templates, see [Plugin-Contributed Steps](#plugin-contributed-steps)) into toggleable rows. Selecting **Fast** clears currently enabled optional steps and submits `enabledWorkflowSteps: []` even if optional-step metadata is still loading; leaving Fast restores the pre-Fast selection plus any steps enabled while Fast was active, with the current workflow's `defaultOn` seed used when that baseline is no longer trustworthy. The dropdown stays available once loaded; any manual reselection before create is submitted as explicit ids and executes even on the Fast task. Workflows with no optional groups render no trigger and omit `enabledWorkflowSteps` unless the operator selects Fast, where the explicit empty array preserves the speed-first opt-out. Unknown or removed ids are skipped during resolution so stale selections never render blank controls or break workflow loading.

## What They Are

A workflow step is a reusable quality gate (AI prompt or script) that can be enabled on tasks. Each gate is an `optional-group` node in the workflow graph; the graph executor runs it and records the outcome onto the task. There is no separate workflow-step execution engine, no `workflow_steps` table, and no step CRUD surface — everything is graph-native.

### The step session that runs out of its budget

For prompt-mode steps, the per-session-attempt budget is resolved by lane: a **review-type** step (Plan Review, Code Review, Browser Verification, post-merge verification, or a workflow-authored review step whose `type` begins with `review`) runs on `workflowReviewStepTimeoutMs` (default 30 min), **never below** `workflowStepTimeoutMs` -- two boards had already raised the shared knob to 2 700 s and 1 800 s precisely to rescue their reviews, and a lane reading its own number alone would shorten a review that completes today, so the review lane takes the larger of the two; and every other prompt-mode step (execution, completion summary) runs on `workflowStepTimeoutMs` (default 900 s). If the primary attempt times out, Fusion disposes and unregisters it before starting exactly one fresh secondary attempt: a distinct configured fallback model is preferred, or the same resolved provider/model and credential identity is retried when no distinct fallback exists. The attempts are sequential, so worst-case wall time can span two timeout budgets. Only the final aggregate outcome is persisted and routed through the graph; a second timeout or malformed secondary response remains a failed, merge-blocking gate with no fabricated approval or further retry.

The split exists because one number for every lane starved the review lanes. Measured from durable audit rows (1 072 recorded gate episodes), completed review durations sat at 8 min median / 13 min p90 / 14 min p95 against that 900 s ceiling -- pinned against it, because the ceiling truncates the distribution -- and 5.0 % of episodes had already consumed two budgets and been terminalized as unreviewed (code review 7.4 %, plan review 3.7 %, post-merge verification 4.3 %). Widening the review budget buys an attempt more *time*, never more *attempts*: the two-attempt ceiling and its fail-closed exhaustion above are unchanged, so a card cannot reach review unreviewed any more easily than before. Both knobs are workflow-scoped and editable in the Workflow Settings panel under **Step execution**; the measured census behind the default and the full contract are in [`settings-reference.md`](settings-reference.md).

Each expired attempt also writes one durable `task:workflow-step-timeout` row, because a task-log line is capped and its overflow is deleted — without the row, "how often does a lane time out, and which one?" is unanswerable after retention. The row names the budget lane, the step, the attempt kind, and the budget that expired; see [run-audit.md](run-audit.md) → The prompt-mode step that ran out of its budget.

Common use cases:

- Documentation review
- QA/test verification
- Security scanning
- Performance checks
- Accessibility checks
- Browser-level verification

## Human delivery hold (FN-514)

A task can carry a per-card **delivery lock**. It changes nothing about which gates run: planning,
execution, verification and every enabled pre-merge gate execute and must pass exactly as before.
The lock adds one wait, at the very end.

**Where it applies.** The graph holds immediately before a node that actually publishes a delivery:
`merge-attempt`, `branch-group-member-integration`, `branch-group-promotion` and `pr-merge`. A PR
workflow's preparatory `pr-create` node is deliberately NOT held — blocking it would deadlock the
very review the operator is supposed to decide on.

**How it holds.** The run suspends and its continuation is parked `held` with a blocked reason, using
the same admission-hold mechanism as an agent-routing hold. No fake `pending` step result is written,
no persisted workflow IR is modified, no failure edge is traversed, and no retry budget is consumed.
Recovery and self-healing treat it as a human wait, never as a fault.

**How it is released.** The parked reason records the decision identity the barrier observed. The
runtime's continuation pass makes the row runnable again as soon as that identity changes — the
operator decided, a dispatch receipt landed, or the lock itself moved — and leaves it parked when
nothing changed, so a patient card cannot spin the graph. That single owner is both the wake-up after
a decision and the recovery for a decision whose wake-up was lost to a crash.

**It is not a stall.** A card waiting for its operator is exempt from in-review stall detection, like
`awaiting-user-review` and an auto-merge-off card. Without that exemption the sweep would record the
same blocker every poll and eventually pause and fail a card whose only « fault » was that a human had
not decided yet. The merge doors stay closed throughout; only the stall classifier is exempt.

**What an approval authorizes.** Exactly one presented candidate and one destination. The candidate
identity binds the lock generation, the effective workflow selection, the review episode, the merge
content (a diff fingerprint, a proven-empty diff, or per-repository workspace fingerprints), the
workspace repository-scope revision, and the server-resolved target. New commits, a fresh review, a
reset, a different base or a new workflow selection all invalidate it. A `create-pr` authorization is
never accepted by a merge door, including during the window before the PR link is projected locally.

**Create PR versus merge.** `create-pr` opens or reuses a pull request for the candidate's
repository, head and base, publishes the link through the existing manual-PR handoff, and returns to
the hold. It is a handoff, not an authorization: delivering afterwards requires a new explicit
command on the current candidate. An ambiguous or lost provider response is reconciled before any
second call, and never falls through to a merge.

**Rejections.** An accepted rejection is a correction obligation, and it is handled inside the graph:
the delivery barrier itself dispatches the correction when it meets a pending refusal, so the work has
an owner rather than waiting for a caller that does not exist. A correction planner — a real
read-only planner-lane session — classifies it as targeted (`fixSteps`) or structural (`replan`) and
produces ordered steps with their files and verification. Publication order is claim → analyse →
publish the amendment (canonical prompt write, read-back, `plan` mirror, and an additive widening of
the declared `## File Scope` so the corrective work is not stranded at merge) → append the steps →
close the episode → resume execution. `replan` means a corrective re-plan IN PLACE: a
versioned amendment published through the canonical prompt path plus replacement steps, never a move
of the card back to Planning and never an erasure of the original plan or of the approved-plan
evidence. The steps carry `remediation.gate: "Human Review"` and reuse the ordinary review → WIP
remediation bounce. A model that is unavailable, or output that is invalid or covers nothing, leaves
the rejection durably closed and retryable — none of them authorizes a delivery, and none of them may
fabricate a Code Review verdict.

## Execution Phases

<!--
FNXC:WorkflowPostMerge 2026-06-26-15:00:
FN-7039 (U7b/U7c) made post-merge graph-native and deleted the legacy merger post-merge path (`runPostMergeWorkflowSteps`). `graphNativePostMerge` is DEFAULT-ON; the graph is the SOLE owner of post-merge execution. Docs must not describe a "merger-owned" post-merge path.
-->

An `optional-group` node's `phase` config selects one of two phases:

- **Pre-merge** (default): runs before merge/finalization; a gate failure blocks completion.
- **Post-merge**: runs after a successful merge. Advisory failures are logged and non-blocking; an enabled `gate`-mode group remains in the review lane until it records an approval, and its failed or revised result does not move the task to Done.

Post-merge runs **graph-native**: after a successful merge the executor continues traversal to any post-merge optional-group node reachable from the merge region (and to plain post-merge nodes that follow a `seam:"merge"` node), running it via the same optional-group execution + recording path with `phase: "post-merge"`. Advisory failures remain non-blocking, while an enabled gate-mode group records its durable approval before crossing into the complete column. This is gated by `experimentalFeatures.graphNativePostMerge`, which is **default-ON** and is now the single owner of post-merge execution — the legacy merger-owned post-merge path was deleted, so there is no fallback and post-merge work runs exactly once via the graph.

<!--
FNXC:PostMergeCloseout 2026-10-12-15:02:
Auto-merge authorization governs autonomous landing, not verification of a landing already proven
on the durable task row. The closeout recovery can dispatch only the authored evidence gate; it
never changes auto-merge, performs another merge, or advances an unmerged manual hold.
-->
<!--
FNXC:ReviewRecovery 2026-11-21-05:01 (RUFU-556):
The sentence this replaces ("only zero durable results are resumable") had been true of the arm that existed
first and stopped being true twice over: FN-9502's adopted ladder re-drives a REJECTED report on a capped
revisit schedule, and RUFU-556 made the operator's Retry a caller of the same seam. The paragraph now names
each arm the code enforces, because an operator reading the old wording would conclude a Retry on a landed
card with a failed post-merge row could never move it - and would be wrong.
-->
When a confirmed landing is durable but an enabled required post-merge gate is still owed, recovery resumes that authored graph node in the existing review lane through the normal continuation fence, including when `autoMerge:false`. This is not an approval or a second merge, and what is resumable is decided per arm:

- **No durable result at all** — any recovery lane may re-seed the gate, bounded by the per-(task, gate) budget of three attempts, counted as the larger of two independent authorities (see the clamp note below).
- **A rejected report** (`failed`, e.g. a `REVISE`) — becomes resumable again on the capped 15/30/60-minute-then-hourly revisit schedule. The revisit ladder itself is never shortened, and a recheck the gate answered costs nothing against the budget: the charge is a dispatch the gate never reported on, so hosted evidence that lands after the early retries is still never stranded by an attempt cap.
- **An explicit operator Retry overrides that schedule** and asks for the recheck immediately, through the same seam, the same fence, and the same named-refusal taxonomy. It overrides the wait and the budget clamp and nothing else: `manualRetry` is honoured only on the rejected arm, every other guard inside the seam still refuses, and the rejected history it re-runs over is kept in the row.

<!--
FNXC:PostMergeRecovery 2026-11-29-04:30 (RUFU-610):
The budget used to count one authority (durable `[post-merge gate reseed]` task-log markers) and the
rejected-evidence arm was exempt from it outright. Twelve landed cards then dispatched that arm 10-12 times
each, roughly hourly, forever: every dispatch closed its continuation row without ever producing a gate
report, and a marker-only count could not see them because the log window rotates and the arm wrote no
counted line. The clamp now reads `max(counted markers, unreported dispatches)` on both arms, where an
unreported dispatch is a `workflow_work_items` row this seam created for this gate that died terminally and
was never followed by a report. A `failed` row is not by itself a death - a required post-merge `REVISE`
closes the identical row shape - so the charge is anchored on the gate's last report instant, which is what
keeps a card whose rechecks keep answering at a permanent zero.
-->
**What the three attempts count.** Two authorities feed one ceiling, and neither may be dropped: the counted log markers are the only signal a card seeded by a pre-sync build carries, and the durable continuation rows are the only signal that survives a rotated or pruned activity log. Reading the same population once per pass means admission and creation can never disagree about how many dispatches exist. `manualRetry` bypasses this ceiling (and only this ceiling); a rejected durable read refuses rather than counting zero, because zero on an unreadable ledger is the unbounded loop back again.

A `pending`, `skipped` (including skipped evidence retained with remediation-archive or bypass provenance), waived, or duplicate row is **not** re-driven and keeps its existing owner; re-seeding one would overwrite a real verdict, so only a new approved result clears that state. Human and engine pauses, active sessions, execution ownership, checkout leases, deleted tasks, malformed workflow resolution, and absent merge proof still block recovery, and a refusal names which of them applies. Manual reconciliation reports whether it resumed the node, remains blocked, or is already complete; it never reports completion until the task is in its resolved complete lane with approved required evidence. The dashboard **Retry** button reaches the same seam for an already-landed card (`packages/dashboard/src/routes/task-post-merge-redrive.ts`): it answers 200 when the verification was re-driven, or 409 naming the seam's reason code with the remedy for it, and a landed card never falls through to the destructive stage restart, because a card whose landing proof is durable has no stage left to discard (RUFU-556).

> **Note on Fast Mode:** When a task has `executionMode: "fast"`, every **pre-merge** optional group is bypassed, including groups explicitly named in `enabledWorkflowSteps`. The graph records terminal `skipped` evidence for each bypassed pre-merge group so merge admission remains auditable. `parse-steps` is retargeted to one synthetic implementation occurrence, per-step `step-review` is routed past without a verdict, and post-merge groups remain active and run normally.

### Which evidence a post-merge gate may demand (RUFU-430)

The built-in `post-merge-verification` gate demands a **post-landing CI delivery record**: the landed SHA, the first push-to-main run at or after it, a Pipeline smoke conclusion, four Test shard conclusions, and four `test-timings-shard-N` artifacts. That record exists only where a CI reporter can produce it, so the requirement is resolved against one project-level fact — `derivePostMergeEvidenceContract()` in `packages/core/src/merge/post-merge-evidence-contract.ts`:

<!--
FNXC:PostMergeEvidenceWording 2026-10-08-04:52 (RUFU-319):
FN-9442 changed what a shard conclusion must SATISFY, and RUFU-319 found that change dropped on `main` by
the `origin-sync 2026-10-05` merge while its tests survived — so this section documented only the artifact
list. Recorded because the difference is operator-visible: the shipped prompt demands the CONCLUSION,
never a green one.
-->

What each conclusion must satisfy is a **completed run plus a disposition**, not a green one. Full Suite and Pipeline smoke are non-blocking signals, so a failed lane is answered by naming the actual failures from the logs and the `post-merge-full-suite-evidence` artifact, establishing whether this task introduced them, and linking the existing or newly created follow-up for unrelated failures; completed red lanes with a documented, supported disposition may receive `APPROVE_WITH_NOTES`. Demanding a green conclusion instead turns an honest reviewer into a permanent `REVISE` on any board whose non-blocking lane is red for reasons this task did not cause — the measured shape behind this rule. Attribution is performed from the available diff, logs, and failure artifact rather than deferred wholesale to the follow-up, and a red shard count or an open follow-up alone is never evidence of a task regression.

<!--
FNXC:PostMergeEvidenceContract 2026-10-01-08:31 (RUFU-457):
This table previously collapsed OneDev and self-hosted GitLab into `none` because Fusion had no reader for
their pipelines. That host-shaped exemption was the bug: it forgave boards that DO have a pipeline and kept
demanding GitHub Actions shard vocabulary from boards that could never produce it. `onedev` and `gitlab` are
real reporters now; a host with no configured endpoint is still `none`. The table is ordered by the derivation
ladder — declaration and the two fail-closed guards resolve before any endpoint is consulted.
-->
| project situation | provider | effect on the gate |
| --- | --- | --- |
| GitHub remote with `.github/workflows/*.yml` | `github-actions` | unchanged: the shard contract is required |
| GitHub remote, empty/absent workflow directory | `none` | not-applicable |
| OneDev origin with a configured OneDev endpoint (host[:port] match) | `onedev` | **owed: the OneDev pipeline record is required** |
| GitLab origin (self-managed instance, or `gitlab.com` with the integration enabled) | `gitlab` | **owed: the GitLab pipeline record is required** |
| any other host with no configured reporter endpoint (Gitea / Bitbucket / plain ssh) | `none` | not-applicable |
| repository with no remote at all | `none` | not-applicable |
| project root unreadable (no checkout, git failure) | `github-actions` | **unchanged — fails closed** |

- The operator can force either direction with project setting `postMergeEvidence` (`{ "provider": "none" | "github-actions" | "onedev" | "gitlab", "baseUrl"?, "tokenSecret"?, "note"? }`, or the bare string). A declaration wins over observed facts; an unreadable declaration is ignored rather than guessed at. A provider declaration that also names the endpoint this origin actually serves reports the stronger `<provider>-endpoint` reason; a malformed `baseUrl`/`tokenSecret` drops that one field, never the whole declaration, because a misspelling must not silently relax a gate. See [Settings reference → Post-merge CI evidence declaration](./settings-reference.md#post-merge-ci-evidence-declaration).
- `not-applicable` means **no blocker, no gate re-seed, no operator waiver** — it is not a pass and fabricates no verdict. The operator bypass affordance still sees the gate, and a durable negative verdict still blocks, with one bounded exception: a refusal recorded *before* a **derived** observation is a verdict about a contract the board could never satisfy (measured: 66 of 98 durable post-merge failures across this fleet named a missing CI pipeline). A refusal recorded after the observation, or any refusal on a board that merely *declared* `none`, stays the operator's call.
- Facts are read once per project root per process from `store.getRootDir()` — never from a card's worktree, which is normally already cleaned up — and an unreadable observation is deliberately not cached, so a transient failure is retried instead of remembered.
- Run-audit records `merge:post-merge-evidence-contract` once per (project, reason) with `provider`/`source`/`reason` only, plus the **non-secret** endpoint facts `endpointHost` (host, plus port only when it is not the scheme default) and `credentialConfigured` (a boolean). The full URL, its path, any userinfo or token, and the remote are **never** recorded — a remote can carry credentials.
- **The exemption invariant (RUFU-457):** every consumer asks `isPostMergeEvidenceUnreportable(contract)` (true only when `provider === "none"`); **nobody** may key an exemption on a hostname, a provider string, or a substring of the remote. With `onedev`/`gitlab` in the union, "not GitHub" no longer implies "nothing to show", so a host-shaped exemption would re-forgive boards that owe pipeline evidence.
- **Non-goal:** Fusion queries **no CI API**. "Reporter" means *a human reviewer can be told where to read the record* — exactly as for Actions. There is no HTTP client, polling, or retry anywhere in this rule; the reviewer reads the OneDev build page or the instance's pipeline page themselves. Both axes are operator-editable surfaces since RUFU-456: the node's `evidence.kind` in the workflow editor, the project's reporter in Settings → Merge (see [Editing the evidence contract from the UI](#editing-the-evidence-contract-from-the-ui-rufu-456)).

The OneDev/GitLab reporter named as follow-up work in the original RUFU-430 rule now exists. What remains open is only that the group is still *enabled* on cards planned before the fact existed, so the verifier lane still runs and records its own refusal there.

#### Who reports a post-merge gate's absence as not a violation, and what the operator is told (RUFU-408)

**One lane reports the absence.** `getPostMergeEvidenceGateStatuses()` in `packages/core/src/merge/confirmed-merge-reconciliation.ts` is the sole producer of `state: "not-applicable"`, and it always names the *cause* in the closed `notApplicableReason` enum. For a gate with no report at all the cause is one of `no-evidence-reporter` (the contract resolves to `none` and the gate demands CI), `delivery-shape` (a workspace-shaped card — each repository's land is proven on its own terms, so the absence was never a violation), or `producer-unreachable` (a reporter-capable board that still cannot answer for this specific landed card); a fourth cause, `verdict-precedes-contract`, belongs to the *other* branch — a durable `REVISE` recorded before a **derived** observation existed is a verdict about a contract the board could never satisfy. *Why those three are tried in exactly that order, and why the producer probe runs against a git reading of the delivery surface rather than against the re-seed taxonomy, is the invariant in [architecture.md](architecture.md) → Delivery surface, not delivery evidence*; `packages/core/src/__tests__/post-merge-evidence-gate-status.test.ts` and `post-merge-producer-surface.test.ts` pin the ladder and its order.

**The engine never re-derives it.** `merge/auto-merge-finalization.ts` and `merge/post-merge-gate-reseed.ts` both consume that measurement, which is why the re-seed seam answers a `not-applicable` gate with `gate-not-resumable` instead of seeding a reviewer onto a gate that can never report (the SANE-507 shape), and why the refusal `workspace` from that seam is a backstop rather than the reason a workspace card would stall — the requirement itself already resolved to `delivery-shape` upstream, so the finalizer completes and never reaches the seam.

**What a reviewer and an operator see.** A `not-applicable` gate contributes no blocker sentence, no re-seed, and no waiver to the card; it is *not* rendered as a pass and no verdict is fabricated (see the bullet above). The card's **Retry** does not re-drive it: `packages/dashboard/src/routes/task-post-merge-redrive.ts` answers `not-applicable` — no route work, no 409 — because re-driving a gate that cannot report is the loop this card is about. The bypass affordance still lists the gate (`deriveReviewBypassTarget`), and the waiver is the human decision that discharges it.

<!--
FNXC:PostMergeExemptionAudit 2026-12-15-12:54 (RUFU-1391):
RUFU-654 measured the shape the census named: a landed card merged with a zero-row post-merge gate whose
release left no record anywhere, so the only live symptom was a completion-claim refusal repeating on the
finalize lane's own cadence. The exemption block in merge/auto-merge-finalization.ts now records every
release it can name as one bounded run-audit row; the History sentence and the row quote the same
measurement. The event's full contract is prose in docs/run-audit.md.
-->
**The exemption release is audited (RUFU-1391).** A `not-applicable` gate releases the finalize path silently as far as the blocker is concerned, but a release with no record anywhere is indistinguishable from a gate nobody looked at — the measured RUFU-654 shape. The exemption block in `merge/auto-merge-finalization.ts` therefore records every release it can name: one `task:post-merge-gate-exempted` run-audit row through the bounded seam, quoting the gate, the ladder's own closed `notApplicableReason`, the git surface, and the landing confirmation the producer-surface observation already measured — the same measurement the card's History sentence names. The row is bounded per (card, gate, reason, surface) episode per 6-hour window of the card's own landing age, so a card held in the release never produces one row per finalize pass at the poll rate. A release whose observation is conclusive but whose card workflow IR could not be resolved (a failed or malformed selection read degrading to the default graph) records the paired withheld row (`outcome: "withheld"`, `reason: "ir-unresolvable"`) instead: a withheld pass writes no History sentence, grants nothing, denies nothing, and never names a gate it could not identify. A card that legitimately rides the default graph because it has no workflow selection at all is resolved against that graph like any other card and is never withheld. The census, its end-to-end reproduction, and the five negative controls that keep the evidence requirement honest live in `packages/engine/src/merge/__tests__/post-merge-zero-row-admission-census.test.ts`; the event's full contract is documented as prose in [run-audit.md](run-audit.md).

**When the absence is terminal instead, three bounded surfaces say so.** A re-seed refusal that can *never* produce the evidence (`workspace`, `no-post-merge-node`, `rerun-budget-exhausted`, `unsupported-store`) is `isTerminalPostMergeReseedRefusal`; a transient one (`active-continuation`, `operator-held`, `workflow-selection-changed`, `no-merge-proof`) keeps deferring per pass and announces nothing. For the terminal class:

| surface | what it writes | bound |
|---|---|---|
| auto-merge finalization | one `task:auto-merge-finalize-post-merge-gate-unreachable` row + one mailbox notice (`system:unrun-post-merge-gate:<task>:<gate>:<refusal>:<bucket>`) + the deferred sentence on the card | one per (card, gate, refusal, 6 h cooldown bucket), across restarts |
| the merge pump and the post-merge evidence holds (RUFU-610) | the *same* shared notice and the same `[post-merge gate unreachable: <refusal>]` marker on the blocker it returns, plus the refusal named in the lane's own log line | the same key as the row above, so a pump poll and a recovery pass agreeing on one card is one announcement, not two |
| the merge-retry router | the refusal is *deferred*, not parked: a History line plus one `task:merge-unrun-gate-retry-deferred` row (`outcome: post-merge-gate-unreachable`) | per merge-failure pass; no `status`, no `error`, no `mergeRetries` spent |
| self-healing's withheld repair | `task:merge-unrun-gate-park-no-action` + a `[unrun-gate-park-withheld]` History line + one notice (`system:unrun-gate-park-withheld:…`) | one per 6 h bucket |

Surfacing is mandatory wherever a lane *dispatches*: a lane that discards the seam's result converts a bounded recovery into a silent steady state, which is how the twelve cards above sat for weeks with the merge door refusing them and nothing telling anyone. No surfacing lane moves, pauses, fails, or completes a card, and a pass that seeded a dispatch or hit a transient refusal keeps the exact unsuffixed blocker sentence it shipped with.

The router leg is the part RUFU-408 added: RUFU-370 wrote the `[post-merge gate unreachable: <refusal>]` marker so the retry seam could tell "try again later" from "this seam can never produce the evidence", and nothing downstream ever read it — so SANE-452, merge **confirmed and landed**, was terminally parked `in-review` / `status: "failed"` with `AUTO_MERGE_RETRY_REJECTED:` every ~28 s. That park is self-defeating: the recovery lanes that could free the card admit only `status != failed`, so parking it removed every route to its own repair. It now keeps the card review-lane and status-null, where the review-stall/wedge authority still counts it as a stalled wait and an operator bypass can act on it. `packages/engine/src/__tests__/reliability-interactions/merge-retry-rejection-parks-task.test.ts` pins the deferral on both rejection surfaces and the unchanged park for every other refusal.

**Every mailbox notice now reports what actually happened.** `deliverMailboxMessageOnce` returns `MailboxNoticeOutcome` — `inserted` (this pass created the row), `deduped` (the window's idempotency key suppressed it), `unavailable` (no store, or it threw or stalled past the bound). The value it replaced, `"delivered"`, covered both of the first two, so a card whose repeat notice had been suppressed still claimed a hand-off; that collapse is why the announcement above could not be bounded before this change — nothing downstream could tell a fresh insert from a suppressed repeat. The union is **exported** for the same reason: five places had re-declared `"delivered" | "unavailable"` as private copies — the `review-escalation-notice`, `stall-park-release-notice`, and `unrun-gate-park-notice` signatures, `auto-merge-finalization`'s `PostMergeEvidenceNoticeOutcome`, and a local annotation in `self-healing.ts` whose value is written verbatim into an audit row — and all five were typechecking against a copy of a contract the helper no longer implemented. `not-sent` survives in exactly one place, `auto-merge-finalization.ts`, and only for the refusal-episode path, where an arm can genuinely have no terminal notice to send; the unreachable-gate announcement can never carry it. Those five now name the shared type, and the `notice` key on every mailbox-backed recovery row carries the same three values.

#### Authoring which evidence a post-merge gate demands

Because the project fact alone would have meant "no post-merge review at all" for a CI-less board, the demanded evidence is also **authored on the group node** (RUFU-430):

```jsonc
// optional-group node config
{ "phase": "post-merge", "defaultOn": true, "evidence": { "kind": "integration-only" } }
```

| `evidence.kind` | reviewer is told to name | exempt when the project has no reporter? |
| --- | --- | --- |
| `github-actions-full-suite` (absent on a GitHub/`none` board = this) | landed SHA, first push-to-main run, Pipeline smoke, 4 shard conclusions, 4 timing artifacts | yes |
| `onedev-pipeline` (absent on an OneDev board = this) | landed SHA, the OneDev MR/pipeline build at or after it, job/step conclusions named individually, published artifacts or a statement there are none, and the trigger | **no — a reportable run is owed** |
| `gitlab-pipeline` (absent on a GitLab board = this) | landed SHA, the pipeline that ran on the default-branch commit at or after it with its own SHA, every job named with status, the artifact list or a statement there are none, and the ref/MR source | **no — a reportable run is owed** |
| `integration-only` (only ever authored) | landed SHA + merge/already-on-main proof, landed content vs deliverable, the project's own verification command result or why none applies | **no — still owed** |

- **Authored vs implied (RUFU-457).** The enforced contract is `authored ?? platformDefault(provider)`, and the order *is* the contract. An authored kind always wins (an `integration-only` gate stays `integration-only` on a GitLab board too — that is a repo fact, not a host fact). An **absent** kind inherits the reporter's platform: `none`/`github-actions`/a missing contract all resolve to `github-actions-full-suite` byte-identically, so no GitHub board's bar moves. This is what closes the "GitHub-only vocabulary" bug — absent is what every built-in and un-updated custom workflow carries, and until now absent meant GitHub wording no matter where the board lives.
- The prompt is generated by `buildPostMergeVerificationPrompt(kind)`; the verdict protocol is shared, so the choice cannot change how the result row parses. The full-suite text is unchanged byte-for-byte, so no existing board's bar moves. The one place an *authored* prompt could be re-materialized per platform (`materializePostMergePrompt` in the engine) rewrites only on a byte-for-byte match against the untampered built-in text, so an operator who edited the prompt in the workflow editor always keeps their own wording.
- `parseWorkflowIr` validates `evidence.kind` against all four values, so a typo cannot persist as an unrecognisable demand. A stored IR whose inner prompt was generated from the full-suite built-in is accepted as-is (the prompt is materialized at dispatch, not stored); one edited past that is only accepted when it names no GitHub-only artifact or no CI evidence at all, so an authored contract survives.
- Why this is per-node and not per-project: `builtin:coding` is the default workflow on every board here and ships the gate with `defaultOn: true`, so nobody chose the GitHub contract — and the only workflow-level escape was one with no post-merge group at all, which also drops the integration review (that review found a real broken backup command on VLLM-078 while refusing for want of shard artifacts).
- The workflow **editor UI** exposes it: select a post-merge optional-group node in the workflow editor and the **Evidence contract** row shows the choice (see [Editing the evidence contract from the UI](#editing-the-evidence-contract-from-the-ui-rufu-456)).

#### Editing the evidence contract from the UI (RUFU-456)

<!--
FNXC:PostMergeEvidenceContract 2026-11-05-06:34 (RUFU-456):
Both axes used to be authored only in files an operator never opens — `config.evidence.kind` in the stored
workflow IR and `postMergeEvidence` in the raw project settings JSON — so the answer to "why is this board
asked for GitHub shards?" was unanswerable at the surface where the choice is made. RUFU-456 adds no
decision logic: it renders the two existing axes and the derivation reason the engine already computes.
-->

The contract has **two independent axes**, and the UI renders each where it is decided:

| axis | lives in | edited at | values |
| --- | --- | --- | --- |
| what the gate **demands** | `evidence.kind` on the optional-group node | workflow editor → post-merge node → **Evidence contract** | `github-actions-full-suite`, `integration-only`, `onedev-pipeline`, `gitlab-pipeline`, or **Inherit** (no authored kind) |
| what the repo **can produce** | project setting `postMergeEvidence` | Settings → Merge → **Post-merge evidence reporter** | Automatic (derive), `github-actions`, `onedev`, `gitlab`, `none` |

Both lists render from the `@fusion/core` exports (`POST_MERGE_EVIDENCE_KINDS`, `POST_MERGE_EVIDENCE_PROVIDERS`) and the reason labels from the `PostMergeEvidenceReason` union, so a kind, provider, or reason added in core cannot silently disappear from a select or a status line.

- **Inherit is not Full Suite.** An absent `evidence.kind` resolves through `resolvePostMergeEvidenceKind({ authored: undefined, provider })`, so an OneDev board inherits `onedev-pipeline` and a GitLab board `gitlab-pipeline`; the historical Full Suite reading is only what `github-actions` / `none` / an unset contract resolve to. The inspector therefore shows **Inherit — platform default for this board** for an untouched node and names the effective contract in its status line, rather than displaying the derived answer as if it had been authored.
- **Reverting to Inherit deletes the key.** Choosing Inherit removes `evidence` from the node config entirely, so an IR the operator never touched keeps its byte-identical absent-means-inherit shape — the editor never persists an empty `evidence: {}` shell, and never writes `evidence` into a node the operator did not touch. Selecting `github-actions-full-suite` *is* an authored choice and does persist: on a OneDev or GitLab board that is a genuinely different answer from Inherit.
- **The status line is one shared measurement.** Both surfaces read `GET /api/post-merge-evidence`, which returns the engine's `resolvePostMergeEvidenceContract` result — `provider`, `source`, `reason`, plus the presence-only `endpointHost` / `credentialConfigured` pair — and render all eight reasons from the core enum: `operator-declared`, `github-remote-with-workflows`, `github-remote-without-workflows`, `onedev-endpoint`, `gitlab-endpoint`, `non-github-remote`, `no-remote`, `repo-facts-unreadable`. An unobservable board (`contract: null`, or a failed read) renders **nothing** rather than a guessed status. The response carries no URL, path, or secret — the remote can carry credentials, and `tokenSecret` is a secret *name*. The route resolves its store **per request**, so each surface reads the URL with the edited board's `projectId` when its host knows one and refetches when that id changes — the sentence describes the board in front of the operator, never a stale or launch-project contract. An unscoped read (a host with no `projectId`) is the documented single-project fallback to the daemon's launch project.
- **Settings → Merge collects OneDev fields only for OneDev.** `baseUrl` and `tokenSecret` appear under the OneDev declaration because OneDev has no other settings surface; for every other provider the engine never reads them, so the UI strips them from the payload rather than storing values nothing consumes. GitLab's endpoint and token stay in the existing GitLab integration settings.
- **A save takes effect without a restart.** Writing `postMergeEvidence` invalidates the resolver's per-root cache (`invalidatePostMergeEvidenceContractCache`), which clears both the cached contract and its audit-dedup entries — otherwise the new declaration would keep serving the pre-declaration contract until the daemon restarted, and a repeated reason would stay permanently un-audited. Unrelated settings writes do not invalidate.
- **A hand-authored invalid kind is refused by the server, not re-authored by the client.** `parseWorkflowIr` rejects it with `optional-group node '<id>' evidence.kind must be …`, a sentence generated by `describePostMergeEvidenceKinds()` from the same allow-list; the editor surfaces that text verbatim on the save-error surface and badges the offending node. There is no second client-side validator and no client copy of the kind list.

#### Where the Full Suite record is read from, and what the gate may never do

<!--
FNXC:PostMergeCiRepository 2026-10-11-03:05 (RUFU-375):
RUFU-430 answered WHICH evidence the gate demands; this answers WHERE it is read from, which the shipped prompt
answered by hardcoding one repository's slug. Measured: 10 of 10 post-merge review failures on boards that are not
runfusion/fusion named a run that does not exist in their repository (FN-9243 … FN-9533), 8 of them on GitHub boards
of their own, and every one ended in a named human waiver — because the only remedy the card text offered was
"verify on main", which is true of a repository the card was never about.
-->

The built-in gate's Full Suite clause reads `{{ciRepo}}`, filled at dispatch from the project setting
[`postMergeCiRepo`](./settings-reference.md#post-merge-ci-evidence-repository), because a repository **slug** cannot be derived
from the git `remote` vocabulary the merge seam already speaks — `merge.pushRemote` / `merge.extraRemoteNames` name
*publish targets* (`origin`, `upstream`), not the hosted-CI project an operator reads. The gate therefore never falls back
to `origin`: RUFU-430's own non-goal is that Fusion queries **no** CI API, so nothing downstream could correct a wrong
repository, and a slug guessed from the checkout's default remote would reproduce the defect on a mirrored, forked, or
multi-remote board while looking authoritative.

- **Unconfigured refuses, honestly and before any session.** The gate records a `skipped` result with
  `notRunReason: "ci-repository-unresolved"` and text saying the CI evidence repository is **not configured** — never that a
  run does not exist, which is the sentence that sent ten operators hunting for a pipeline instead of filling in one
  setting. No model runs, so the refusal costs no tokens, and the operator remedy names the setting key.
- **The guardrail is authored in the prompt, not implied.** Every generated post-merge text ends with a `## Publishing rules`
  section: publishing goes to the configured remotes only, and creating or updating a pull/merge request is **forbidden** —
  publishing and PR creation belong to Fusion's merge seam. RUFU-348 measured `FN-9243` opening and leaving behind a stray PR
  because the old text only said "do not push again". The section carries no `{{ciRepo}}` token, so an `integration-only`,
  OneDev, or GitLab contract gains the rule without gaining a substitution requirement.
- **Refusing is not refusing everything.** The repository parameterization never suppresses the integration review: a board
  that cannot name its CI repository loses the CI-shaped evidence demand, and `evidence.kind: "integration-only"` remains
  authored on the node and still owed. A refusal must therefore not delete the card — it is one missing setting, not a
  gate to waive away.
- **Which text triggers it.** The trigger is the `{{ciRepo}}` token in the text being dispatched, not the node's
  `requiresCiRepository` flag: a contract materialized to `integration-only` / `onedev-pipeline` / `gitlab-pipeline` carries
  no token, so those boards keep dispatching exactly as they did — demanding a GitHub `owner/repo` from a board with no
  GitHub CI is the fail-closed-on-the-wrong-question shape RUFU-430 forbids. Reading the token also means a raw `{{ciRepo}}`
  can never reach a model: either it is filled, or the gate refuses.


<!-- FNXC:MergerLaneCensus 2026-11-04-02:43 (RUFU-463): what the merge lane may conclude, and from which read. -->

### What a merge lane may conclude from a board census (RUFU-463)

The Workflow Merger wakes on a heartbeat and re-reads its instructions on every wake, so a lane that
could not answer "which cards may I actually land?" cheaply re-derived the answer with a hand-written
scan each time. Measured on one board: ~50 merger ticks a day, nearly all record-only, each re-deriving
merge authority from task mirrors, `git` ref listings, and gate rows. Four defects in one week each
printed a value with exactly the shape that authorizes an unauthorised merge — a derived value bound
inside a collection loop and read after it, which reported two review cards as `column=done` with a false
`APPROVE_WITH_NOTES`; a text grep for a task id that matched a commit merely *mentioning* that id; an
anchored `for-each-ref --format=… %(objectname)` read that reported no refs at all while 46 lived; and a
field read from the wrong path that reported "cards filed by me: []" on 38/38 rows. None of those was
plausible-but-wrong; each was a wrong read of a real store.

The lane's answer is one canonical, read-only tool: `node scripts/merge-census.mjs --repo .` (stderr
captured, `2>&1`). It prints sentinel-delimited output (`SENTINEL-START` / `SENTINEL-END`), a `mirrors: N`
count **before** the report, and exactly one machine-readable
`disposition laneRows=N authorityVerdict=<v> actionTaken=<a>` line. Rules the lane must respect:

| Question | The only answer the lane may take |
| --- | --- |
| Which verdict governs a card? | The **latest authoritative verdict** over the card's gate rows and their nested `priorAttempts`, ranked by full ISO `completedAt`. A row with only `output` bytes is **not** a verdict; a `skipped` row with no verdict and no waiver is not an approval. |
| When does a verdict authorize merging? | Only when it sits on the card's own **content gate** (`code-review`). A `plan-review` approval never authorizes a merge, so `authorityVerdict` can read `covered-approval` while `actionTaken` reads `hold`. |
| What is an operator waiver? | A bypass is operator-covered approval only when **both** `bypassedBy` and `bypassedAt` are present; one key alone is a partial write, not a waiver. |
| How many tries did a gate get? | `1 + len(priorAttempts)` on that gate's own row — the live engine nests attempt history **per gate row**, not at task level. |
| May anything be concluded from a broken read? | **No.** A non-zero exit, an `incomplete:` line, or a `refProbe:invalid` marker forbids every negative conclusion (branch absent, no approval, not landed): wait or escalate. An empty `refs/heads/fusion/*` census is treated as an unreadable namespace, never as absence — the two are indistinguishable from the read, and the §1d incident was exactly that confusion. |
| Does a branch belong to a card? | The commit's trailer **value** (`Fusion-Task-Id:` / `Task-Id:`) must equal the card id; a message that only mentions the id proves nothing. Landed means the ref tip is an ancestor of `HEAD` (`merge-base --is-ancestor`), never a message grep. |
| Did the lane change since last tick? | `laneDigest`, a SHA-256 prefix over the lane's authority facts plus the worktree inventory, deliberately excluding run wall-clock. When it equals the stamp the lane already holds (`unchanged: yes`), the tick is record-only. `--task <ID>` cross-checks never read or write that stamp. |

A decision to act additionally requires a **second, differently-written read** — the same card through
`node scripts/merge-census.mjs --repo . --task <ID>` — agreeing with the lane row. The durable wording of
this rule lives in the built-in lane seed
(`BUILTIN_WORKFLOW_ROLE_AGENT_DEFAULTS.merger.instructionsText`,
`packages/core/src/agents/workflow-role-agent-defaults.ts`), it is pinned by
`packages/core/src/__tests__/workflow-role-agent-defaults-merger.test.ts`, and the extractor defects above
have fixture regressions in `scripts/__tests__/merge-census-contract.test.mjs` and
`scripts/__tests__/merge-census-git.test.mjs`.

<!-- FNXC:GateEvidenceRead 2026-12-01-21:26 (RUFU-606): the canonical agent read path for gate results, and
     what a superseded row is worth. -->

### Where an agent reads gate results (RUFU-606)

A retry, handoff, bypass, or leave-alone decision turns on two fields of a card: `workflowStepResults`
(which gate is `passed` / `failed` / `skipped`, whether an operator waiver is present) and `mergeDetails`
(`mergedAt`, `mergeConfirmed`, `commitSha`). For a long time no read surface an agent lane could actually
reach carried either. `fn_task_show` named neither field; the `.fusion/tasks/<id>/task.json` mirror is one
physical line, so past the reader's 50 KiB cap it is unreadable, and a byte-grep of it is actively wrong —
`bypassedBy` was measured matching 3 times on a card whose two gate rows both carry `bypassedBy=False`,
because the match lands in serialized schema text, not in a gate row. Lanes that could not see these fields
asked another agent and wrote the answer onto the card as fact.

The canonical read is the **`Gate & merge evidence` block** that `fn_task_show` and `fn task show` print on
every card, produced by one `@fusion/core` projection (`projectTaskGateEvidence` /
`renderTaskGateEvidenceSection` in `packages/core/src/tasks/task-gate-evidence.ts`) shared by all five
surfaces — the pi extension tool, the engine shared read-tool factory (which also serves dashboard chat),
the triage tool, the planning-board tool, and the CLI — so a surface cannot drift from its siblings. Merge
facts are read **only** from `task.mergeDetails`; `Task` has no flat `mergedAt` / `mergeConfirmed` /
`commitSha` to read, and `MergeDetails.landedBranchTipSha` is branch evidence that is never projected as a
landing. Two distinctions the reader must keep apart:

- **`enabled, no-result` vs `enabledGates: unknown`.** The first says an enabled gate produced zero result
  rows, so it never ran. The second says enablement was never recorded, so zero gates are *not* proven.
  Collapsing them is how a required-but-unrun gate disappears from view.
- **`archivedAt=` vs a bypass.** A remediation archive is automatic bookkeeping; only `bypassedAt` together
  with `bypassedBy` is an operator waiver. The projection prints bypass tokens on a bypassed row and never
  on an archived one.

**A row carrying `supersededAt` is retired evidence.** It still carries its old `status` and `verdict`, but
it satisfies no gate: `isPlanReviewSatisfied`, `hasRecordedCodeReviewVerdict`,
`getLatestFailedPreMergeReviewStep`, the operator bypass, the arbitration fence, follow-up approval, and the
dashboard review-identity predicate all exclude it. It is not a deleted row — supersession stamps the
existing row, and an upsert keeps one row per `workflowStepId` — so a retired plan-review episode is often
the *only* row that gate has. The projection therefore prints `superseded (not current evidence)` ahead of
`status=` rather than reporting the gate as having no result, and `supersededReason` (a fixed enum) never
decides the state on its own — `supersededAt` alone is the authority.

`GET /api/tasks/:id/workflow-results` is **not** the agent path: it is the dashboard UI's authenticated
route, and an agent lane holds no session for it. `fn task show` is.

## Execution Modes

- **Prompt mode**: starts an AI agent for the step
- **Script mode**: runs a named script from project settings (`settings.scripts`)

Prompt mode can run with readonly or coding-capable tool access depending on step/template configuration.

<!--
FNXC:AgentSteering 2026-06-30-14:18:
Workflow-step prompt agents are reviewer-style gates even when they do not call the shared reviewStep helper. They receive the same canonical user-authored task comments and legacy steering context as Plan Review and Code Review so Browser Verification and custom gates evaluate explicit operator requirements.
-->

Prompt-mode workflow-step agents receive user-authored task comments plus legacy steering entries in the step **request** prompt (`buildStepPrompt`/`buildReducedStepPrompt`). Agent-authored comments are excluded, duplicate ids are de-duped, and this context is omitted when no user-authored entries exist.

RUFU-267: the step's serialized **system prompt** is a constant (`WORKFLOW_STEP_SYSTEM_PROMPT`) — the card identity sentence, the agent's memory bodies and its rating summary all ride the step request, because a workflow-step session rebuilds its prompt for every step of every card and any per-card byte in the head defeats provider prefix caching. See `docs/architecture.md` → "Serialized prompt byte-stability".

## Tool Modes

`toolMode: "readonly"` is enforced as a hard session-level allowlist. Readonly workflow-step agents can only access:

- `read`
- `grep`
- `find`
- `ls`
- `fn_web_fetch`
- `fn_task_show`
- `fn_task_list`
- `fn_insight_list`
- `fn_insight_show`
- `fn_list_agents`
- `fn_get_agent_config`

Readonly steps cannot hold `edit`, `write`, `bash`, or task/agent mutation tools. Attempts to use denied tools fail closed with `READONLY_VIOLATION` and are surfaced as a `[readonly-violation]` workflow-step failure outcome.

A graph prompt node may declare `config.readonlyMcpServers` as an array of non-blank configured MCP server names. For example, a Plan Review inner prompt can use `{ "toolMode": "readonly", "readonlyMcpServers": ["nav"] }` to use semantic navigation without receiving coding tools. Only listed servers are connected and exposed; unlisted servers never start, and tool origin is re-checked before exposure. The key is validated recursively in optional-group templates, is graph-node configuration rather than a legacy persisted configured-step field, and an absent key preserves the normal no-MCP readonly behavior. Reviewers are judge-only and remain read-only by default. If an operator explicitly enables the workflow's reviewer inline-fix setting, a review step is promoted to coding mode, this readonly-only opt-in is omitted, and normal coding-mode MCP policy applies.

A declaration in that list that is not a string is a damaged persisted record, not a smaller allowlist. The engine never drops such an entry and runs the reviewer on what survived — a read-only reviewer whose allowlist silently lost servers would be a capability change with no record that it happened — and it never swallows the resulting error either, because making the crash disappear is how a review gets approved over empty input. The node refuses before a reviewer session exists and before any review-input fingerprint is computed, publishes the value `workflow-metadata-invalid:readonlyMcpServers:<count>` as its graph node value, and writes one History line on the card naming the field, the number of unusable entries, and the repair owner: the workflow definition or the card's persisted step metadata, never the task prompt. The card then **holds** for operator repair. It is deliberately not replanned (a replan regenerates `PROMPT.md`, which is not the damaged artifact, so the card would re-refuse on every cycle) and not retried like a provider outage (no resume budget is spent re-dispatching a row that will fail identically). The same rule covers the other lists read out of persisted JSON — a declared repository scope at the merge door, the no-commit eligibility predicate, and the remediation scope guard — each of which refuses and names its own field rather than reading a scope that lost entries. An empty or whitespace-only review specification keeps its existing refusal unchanged.

Use `toolMode: "coding"` for any prompt step that must modify files, run shell commands, or perform mutation actions.

## Gate Modes

A gate node also has a `gateMode`:

- **`gate`**: failures block merge/completion and follow normal remediation/retry flows.
- **`advisory`**: authored `REVISE` outcomes are recorded as `advisory_failure` and shown as polish feedback, but never block merge. A prompt step inside a merge-consulted optional group must still emit a structured verdict even when its gate mode is advisory; advisory controls routing severity, not whether an approval may be unauthored. A verdict-required result that still has no verdict is always terminally `failed`, never `advisory_failure`.

Defaults:
- gates are `advisory` by default (advisory-by-default per FN-4368); opt in to `gate` by setting the node's `gateMode` in the [Workflow Editor](./workflow-editor.md).

A task paused awaiting a prompt/script gate's cli-approval or ask-input response (`pausedReason` prefixed `workflow-cli-approval:` or `workflow-input:`) is one of the five stages the records-only planner-overseer monitor watches (`workflow-gate`, `packages/engine/src/planner-overseer.ts`, FN-7511) — see **`docs/architecture.md` § "Planner overseer monitoring (records-only)"**.

## Built-In Quality Gates

<!--
FNXC:WorkflowStepTemplate 2026-06-26-15:00:
FN-7039 (U6) DELETED the `WORKFLOW_STEP_TEMPLATES` built-in catalog array (the former 7-template value export). Built-in gates are now inlined IR optional-group node builders. Docs keep the conceptual list of gate kinds but must not reference the deleted array/catalog.
-->

The built-in quality gates ship as inlined `optional-group` node builders in `@fusion/core`, not as a template catalog (the former `WORKFLOW_STEP_TEMPLATES` array was removed):

- **Browser Verification** (`browser-verification`, `builtin-browser-verification-group.ts`) — browser-automation-style checks for UI validation flows; an optional-group node on `builtin:coding`, `builtin:legacy-coding`, and `builtin:stepwise-coding`.
- **Plan Review** (`plan-review`, `builtin-plan-review-group.ts`) — default-on plan readiness review before `builtin:coding` or `builtin:stepwise-coding` moves from planning to step parsing/execution.
- **Code Review** (`code-review`, `builtin-code-review-group.ts`) — the inlined code-review gate.

The Browser Verification inner prompt node carries `requiresBrowser: true` while keeping `toolMode: "coding"`. When that step runs, the executor best-effort adds the `agent-browser-navigation` skill (when the agent-browser plugin is installed), runs a bounded non-fatal `agent-browser --version` preflight, and writes start, availability, and finish entries into both the task log and the task's agent log. A missing or timed-out `agent-browser` binary is logged as an actionable warning rather than failing the step solely because of the preflight; the prompt can still fast-bail or report a normal verification failure. Because Bash tool events are already streamed to the agent log, `agent-browser open ...`, `agent-browser snapshot ...`, and related commands appear as the browser-verification activity the step performed.

Plugin-contributed gate kinds (documentation review, QA, security audit, performance, accessibility, frontend UX design, etc.) can still be supplied as palette templates; see [Plugin-Contributed Steps](#plugin-contributed-steps).

Built-in gate prompts emit the structured `{"verdict":"APPROVE|APPROVE_WITH_NOTES|REVISE","notes":"..."}` envelope (final line JSON only). The legacy `REQUEST REVISION` prose path remains as a backward-compatible fallback. See [Prompt-mode Structured Verdict Contract](#prompt-mode-structured-verdict-contract).

## Plugin-Contributed Steps

Installed plugins can provide **workflow step templates** that act as the workflow editor's optional-group **palette**. `GET /api/workflow-step-templates` now serves **plugin-contributed templates only** (the built-in catalog was removed) and the editor projects each palette template into an `optional-group` node you drop into a workflow graph.

Plugin entries are labeled/grouped as plugin-contributed (including plugin attribution in the template metadata) so you can distinguish them from Fusion's inlined built-in gates.

A palette template still carries the same `prompt` or `script` mode, `pre-merge` or `post-merge` phase, and `defaultOn` behavior; once projected into a workflow it executes exactly like any other optional-group gate.

For plugin installation and authoring details, see the [Plugin Authoring Guide](./PLUGIN_AUTHORING.md) (Section 16: Registering Workflow Steps).

## Authoring a Custom Quality Gate

<!--
FNXC:WorkflowStepCRUD 2026-06-26-15:00:
FN-7039 (U5/U6) deleted the Settings → Workflow Steps manager and its CRUD routes. Custom gates are now authored as optional-group graph nodes in the Workflow Editor. Docs must point at the editor, not a Settings form.
-->

There is no longer a Settings → Workflow Steps manager or step CRUD form. To add a custom quality gate, open the [Workflow Editor](./workflow-editor.md), duplicate a built-in (or edit a custom workflow), and add an `optional-group` node:

- Set the node's `name`, `defaultOn`, and `phase` (`pre-merge` / `post-merge`).
- Author the gate inside the node's `template` subgraph as `prompt`/`script`/`gate` nodes (single pass, no rework edges).
- Tasks persist operator-selected gate ids via `enabledWorkflowSteps`; runtime/display also includes gates whose nodes declare `defaultOn: true`, while edit controls show only the persisted selection.

Plugin palette templates (above) can be dropped in as a starting point instead of authoring a node from scratch.

## Model Overrides for Workflow Nodes

<!--
FNXC:WorkflowModelBinding 2026-08-18-23:38:
FN-7771 lets workflow authors bind reasoning effort per session-running node, independently from provider/model. The canonical vocabulary now includes both opt-in `xhigh` and `max`; node-level thinking remains strongest so a custom workflow can pin a high-effort review or low-effort execution seam without changing task-wide or lane defaults. Model-bound dashboard controls narrow only when `/api/models` carries pi capability metadata; unknown metadata keeps the canonical fallback.
-->

A prompt-mode gate node can set its own model with:

- `modelProvider`
- `modelId`
- `thinkingLevel` (`"off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max"`)

If a node also sets `config.credentialInstanceId`, execution resolves that configured instance for the node's provider/model pair; clearing it uses the provider default credential. If both model fields are set, node execution uses that provider/model pair; otherwise it falls back to default model selection. `thinkingLevel` is stored as `config.thinkingLevel` and can be set or cleared independently from the model pair. Runtime reasoning-effort precedence is **node/step `thinkingLevel` → task `thinkingLevel` → workflow lane thinking override (`executionThinkingLevel`, `planningThinkingLevel`, or `validatorThinkingLevel`) → global lane thinking override → project default thinking override → global `defaultThinkingLevel`**. The lane settings accept `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, or `max`; unset means inherit. Model-bound controls offer only the selected model's documented levels (`null` excludes a level and `xhigh`/`max` require a mapped string); without metadata they offer the canonical list. This applies to prompt/gate custom nodes, the `execute` and `step-execute` seams, triage/planning, and `step-review` reviewer sessions. Dashboard node summaries show unpinned provider/model state as **Default model**; the inspector's inline thinking selector shows the resolved project default (e.g. "Default (off)") when no node-level thinking value is pinned.

## Default-On Behavior for New Tasks

`optional-group` nodes support `defaultOn`.

When `defaultOn: true`, the gate is effectively enabled for execution and in-progress display even if the task's persisted `enabledWorkflowSteps` array is empty. Creation and edit controls still use the persisted selection as their source of truth, so operators can distinguish an explicit stored toggle from a workflow-authored default.

## Workflow Step Revision Loop

A review revision produces its remediation before any review-to-WIP move is requested. Reviewers are judge-only by default and never repair their own findings in-session; a Code Review `REVISE` becomes visible executor-owned work. Named-remediation workflows append visible `Fix:` steps after the untouched task history and then a pending `Testing & Verification` step; trailing-reopen workflows instead use their reopened pending occurrence. Every post-completion appender records the shared step-ledger reopen marker atomically with that new work, and starting a still-`pending` occurrence also records re-entry, so the resumed foreach skips completed history, executes the pending remediation, and can take its success edge back into review. Previously completed verification occurrences remain completed, while the fresh trailing occurrence makes another verification pass mandatory before the revised card can return to review. The parse node preserves live remediation steps across the post-bounce run; dedupe and scope checks still apply. A workflow's stored revision value or authored optional-group `maxRevisions` bounds the wave count, with standard Code Review defaulting to three.

A Code Review `REVISE` must contain structured, file-specific Fix-step records. If a reviewer nevertheless omits usable records or only reports out-of-scope files, Fusion appends one deterministic pending Fix step that directs the executor to turn that feedback into concrete implementation work and returns the card to WIP; it never leaves Code Review blocked for that omission. Verification and unrelated gates retain their evidence-based non-blocking release behavior when no actionable remediation exists. Automatic failed-review revival claims the exact keyable review-input signature before it consumes budget or narrates an attempt. The claim has an owner and every refresh or release is fenced by step id, signature, and owner, so a concurrent runner cannot duplicate the attempt and an overtaken runner cannot clear a newer round's claim.

A gate can request implementation revisions instead of just blocking completion. The revision/remediation flow runs through the **graph executor**, which calls the same executor revision primitives described below (the legacy `runWorkflowSteps` loop that previously owned this flow was deleted).

### Declined remediation attribution and delivery (RUFU-902)

When the automatic remediation producer declines a failed pre-merge review gate, the card must say what actually happened — and must never be handed a lever that would ship what the review refused. Four rules govern the park sentence and its witness:

- **The bypass is withheld against an unresolved critical finding.** A park owner sentence never offers the privileged review bypass when the failed row carries a finding with `severity: "critical"` whose `resolution` is absent or explicitly `"open"` (core's contract: absent means open and is never persisted as `"open"`, so both shapes occur). The gated sentence names the finding count and the fact that the review authored a blocking opinion, because the bypass would distribute exactly what the review refused. The policy lives in one canonical predicate (`offersBypassAgainstUnresolvedCritical` in `review-remediation-refusal-text.ts`) consulted by every bypass-offering owner arm; with no unresolved critical finding the owner texts stay byte-identical. The `round-proven` owner carries no bypass offer and the worktree-acquisition remedy arm is proven by its own predicate, so neither is gated by findings.
- **The park reads the producer report instead of asserting on faith.** `requestPreMergeOptionalStepFix` fills an additive `report` out-param (`{ called: true; scheduled: boolean; narrated: boolean; appenderOutcome? }`) before every return, keeping its `boolean` return type. The graph-failure park splits the former `producer-declined` residue into `producer-declined-silent` (the producer declined and NO explanation reached the card — a producer defect) and `producer-declined-narrated` (the producer's own line recorded the exit, now read from the report). No report means no evidence of narration, so the silent variant is the honest default.
- **A narrating appender outcome counts as explanation.** The silent-decline witness only calls a round un-explained when nothing narrated it: `narrated` folds in the proxy witness AND the appender outcome classifier (`appendReviewRemediationOutcomeNarrates`), because the remediation appender writes through its own dependency bag the witness Proxy cannot see. The five `released-*` kinds and `superseded-scope` write their own card lines and classify as narrating; `superseded-review`, `duplicate-no-new-work`, and `not-applicable` are silent; `appended` is a schedule, never consulted as a decline; `budget-exhausted` is narrated by the caller's convergence ladder, not the appender.
- **The diagnostic survives its own sink.** The witness write and the park diagnostic write go through one bounded delivery ladder (`review-remediation-diagnostic-delivery.ts`): one attempt, one immediate retry, then a `task:review-remediation-decline-undiagnosed` audit row plus an error log. There is no mailbox or task-comment fallback — a comment would wake an agent with an engine diagnostic. Even a total failure leaves the class visible on the card, because the `status: "failed"` badge write carries the same cause-bearing sentence through an independent surface. See `docs/run-audit.md` → Undiagnosed review-remediation diagnostic delivery.

### How It Works

Prompt-mode gate output is parsed in this order:

1. A structured JSON verdict (`parseWorkflowStepVerdict`), which is the only form that can approve
2. Fail-safe prose revision requests (`inferWorkflowStepVerdictFromProse`)
3. A classified `malformed` result when no authoritative verdict was emitted

#### Structured Verdict Output

Use a JSON object with this schema:

```json
{ "verdict": "APPROVE|APPROVE_WITH_NOTES|REVISE", "notes": "..." }
```

- Valid `verdict` values are exactly: `APPROVE`, `APPROVE_WITH_NOTES`, `REVISE`.
- `notes` is required and must contain a short rationale naming what was checked and why the verdict was reached. When a structured verdict leaves it blank, Fusion first recovers the reviewer's surrounding prose, then a bounded list of its finding titles; if neither exists, the live session receives one bounded, verdict-preserving request for notes. If that request also produces nothing, Fusion substitutes deterministic engine narration that states the verdict and why reviewer-authored rationale is unavailable; it never fabricates rationale or changes the verdict. Each repair attempt records the fixed outcome through the bounded `task:review-notes-repaired` run-audit event.
- The parser checks fenced and inline JSON candidates, and the **last valid candidate wins**. Inline scanning keeps every balanced object (including nested objects) and is string-aware. If that scan detects desynchronization from arbitrary prose (an unpaired brace, quote, or stray close), it also recovers recent full JSON lines and `JSON.parse`-arbitrated brace slices across a generous trailing window. Fairly allocated close/open-anchor budgets preserve payloads with braces or escaped quotes in strings, many findings, and brace-bearing prose after the payload; recovery is based on scanner desync, not whether the payload happens to be near the end.

Accepted shapes:

- Fenced JSON block (supports both ``` and ```json fences):

```json
{"verdict":"REVISE","notes":"Fix auth lock handling in src/auth.ts."}
```

- Inline JSON object scanned from prose:

`Review complete. {"verdict":"APPROVE_WITH_NOTES","notes":"Looks good; consider tightening error copy."}`

Additional example:

`{"verdict":"APPROVE"}`

#### Prose Fallback

Prose is supported only in the fail-safe direction: it may request a revision, but it can never grant approval. Output beginning with `REQUEST REVISION` (case-insensitive), or an explicit prose `Verdict: REVISE` / `Status: REVISE` line, maps to `REVISE`. Remaining text is retained as reviewer-authored notes; when nothing follows `REQUEST REVISION`, notes default to `"Revision requested"`.

Approving prose such as `looks good`, `LGTM`, `ship it`, or `Verdict: APPROVE` is not authoritative without the trailing JSON object and is recorded as malformed. The same rule governs the reviewer and Plan Review lane: reviewer prompt templates require a trailing JSON verdict object, while human-readable verdict headings may only downgrade to `REVISE` or `RETHINK`.

#### Malformed Output

When a verdict-required response has no authoritative JSON verdict and is not a fail-safe prose revision, Fusion asks the already-live reviewer once for the verdict envelope only. This bounded follow-up forbids re-reviewing and tool use, accepts only the exact declared verdict tokens, and emits `task:review-verdict-repaired` with identifiers and fixed outcomes only. If the follow-up is empty, invalid, fails, or times out, Fusion records the response as `malformed` with one of three reasons: `no-verdict`, `unreadable-structured-verdict`, or `prose-approval-without-json`. The original reviewer output remains visible, and deterministic engine narration explains that the review did not complete because no usable JSON verdict object was emitted.

A verdict-required optional-group result with no verdict is persisted as terminal `failed` and can never become `advisory_failure` or a `passed` approval. The failed record blocks merge and remains selectable by the audited privileged review bypass. While the card sits in its review lane, this row also decides what **Retry** may do: the two retry surfaces that hold only a `TaskStore` (`fn_task_retry`, CLI `fn task retry`) refuse the retry and write nothing, since resetting recovery state leaves the row itself in place; re-seeding the gate is ProjectEngine's fenced action, reached from the dashboard Retry route or the engine's chat retry (RUFU-769).

### Behavior

When a revision is requested:

1. Fusion scope-checks any explicit file paths named in the feedback against the task's declared `## File Scope`
2. In-scope feedback is appended to a **Workflow Revision Instructions** section in the task's `PROMPT.md`
3. Explicitly out-of-scope feedback is forked into a dependent follow-up triage task instead of mutating the original task branch
4. If both kinds are present, Fusion splits the feedback: the original task reruns only with the retained in-scope block while the follow-up captures the unrelated work
5. If no in-scope feedback remains after splitting, the original task is left untouched and continues its normal completion path while only the follow-up task is created
6. When the original task retains in-scope feedback, only the last implementation step is reopened and a fresh executor session is scheduled

### Feedback Format

Required for every approving prompt-mode review:

```json
{"verdict":"REVISE","notes":"[Clear, actionable description of what needs to be fixed]"}
```

Also valid for approvals:

```json
{"verdict":"APPROVE","notes":"Reviewed the scoped implementation and targeted verification; both satisfy the acceptance criteria."}
{"verdict":"APPROVE_WITH_NOTES","notes":"The implementation is correct; the non-blocking follow-up is described below."}
```

Fail-safe revision fallback (never an approval):

```
REQUEST REVISION

[Clear, actionable description of what needs to be fixed]
```

The revision block replaces any prior revision instructions (no accumulation). Persisted workflow-step results mirror the final human-readable rationale into both `output` and `notes`; workspace review aggregates preserve each repository's rationale in their combined narrative.

By default this split-and-fork behavior is enabled through the project setting `workflowRevisionForkOnScopeMismatch`. Set it to `false` to restore the legacy behavior that appends all workflow revision feedback to the original task even when it references files outside the declared File Scope.

### End-of-step file-scope invariant for prompt pre-merge steps (FN-4343)

<!--
FNXC:WorkflowScopeLeak 2026-06-26-15:00:
KNOWN FOLLOW-UP: the FN-4343 per-step end-of-step scope-leak invariant (and its `workflowStepScopeEnforcement` setting) has NOT yet been replicated on the graph-native optional-group execution path. The setting is still declared and round-trips, but the graph executor does not run the per-step invariant. Merge-time File Scope enforcement is a separate gate in the unified AI-merge `landOneRepo` seam; it evaluates the approved clean-room squash before the integration ref advances.
-->

> **Known follow-up (not yet on the graph path):** The original FN-4343 per-step invariant ran after each successful prompt-mode pre-merge workflow step under the legacy `runWorkflowSteps` loop. That loop was deleted in the graph-native cutover, and this per-step invariant has **not yet been replicated** on the optional-group graph path. The `workflowStepScopeEnforcement` setting (`"block"` / `"warn"` / `"off"`, default `"block"`) is still declared and round-trips, but the graph executor does not currently enforce it per step. Merge-time File Scope enforcement (`FileScopeViolationError` and squash/file-scope overlap) runs at unified AI-merge `landOneRepo` before landing, so off-scope writes are still caught at merge.

<!--
FNXC:FileScopeSharedReader 2026-11-23-13:00 (RUFU-960):
Merge-time File Scope enforcement and the review/verification remediation derivation used to disagree
about what a card declared, because the merger kept its own private `## File Scope` line rule. Measured
before the fix: a bullet annotated after the closing backtick (`- \`packages/a.ts\` -- see \`packages/b.ts\``)
yielded zero patterns to the merger while the store parser yielded its path. One shared reader now
serves every consumer; the paragraph below is the contract, and the accepted deltas are listed so a
future author reads them as decided rather than as drift.
-->

**One declared-scope reader, three dispositions (RUFU-960).** The merger now reads a card's declared scope through the same shared harvest the store parser uses (`extractEffectiveWriteScopeFromPrompt` in `@fusion/core`), so the merge-time diff-scope check, the squash/file-scope invariant, and the review/verification named-remediation derivation cannot disagree about what a card declared. A `## File Scope` bullet that is not a leading backticked path declares nothing on any of them: the diff-scope check and the squash invariant read an empty declared list as "no declared scope" and skip, while `partitionConflictsByFileScope` reads it as everything-in-scope and the named-remediation derivation reads it as an empty scope and declines the candidate as upstream work (Verification releases non-blocking with no fix steps, Code Review gets its generic fileless fallback). Sharing the reader is what makes the declared list identical; it deliberately does not make those dispositions identical. The four shapes whose declared list changed when the merger adopted the shared reader are pinned by tests in `packages/engine/src/__tests__/merger-diff-scope.test.ts` and `review-gated-remediation-steps.test.ts`: a bare unbackticked bullet declares nothing; a section mixing backticked and bare bullets now counts the bare-only file out of scope (a new warning, and under `strictScopeEnforcement` a new refusal); such a shrunken declaration narrows named remediation as just described; and paths the shared classifier excludes, `.fusion/**` metadata evidence plus any bullet under an exclude or read-only context line, are no longer scope entries.

The original (legacy) invariant evaluated files newly touched by a prompt-mode pre-merge step (committed delta plus uncommitted working-tree edits):

- If declared `## File Scope` was empty, the invariant was skipped.
- If task `scopeOverride === true`, it was bypassed (same semantics as merge-time scope enforcement).
- If touched files had zero overlap with declared scope, it emitted a scope-leak log and applied `workflowStepScopeEnforcement` (`"block"` → mark `failed` + request revision; `"warn"` → log and pass; `"off"` → disable).

### Executor `fn_task_done` scope-leak guard for Plan-Only tasks (FN-4482)

Fusion also enforces a completion-time scope-leak check in the executor `fn_task_done` path:

- Applies to tasks with declared `## File Scope`.
- Uses touched files from branch committed delta plus uncommitted working-tree edits at completion time.
- Emits `[scope-leak]` activity-log entries when touched files are off-scope.
  - Off-scope touched-file and declared-scope lists are truncated to the first 10 entries with `… (+N more)` when longer.
  - Log entries include `total off-scope=` and `total scope=` counters so full list sizes remain explicit.
  - In `"block"` mode, the `fn_task_done` refusal message uses the same truncated off-scope preview.
- Honors `task.scopeOverride === true` as an explicit bypass.

`planOnlyScopeLeakEnforcement` controls Review Level 1 behavior:

- `"warn"` (default): log and allow completion.
- `"block"`: refuse `fn_task_done` and ask the agent to revert off-scope paths.
- `"off"`: disable this completion-time guard.

Review Level `0` and `>=2` run in warn-only telemetry mode (never block).

<!--
FNXC:TaskDoneVocabulary 2026-12-15-20:16 (RUFU-1388):
This section answers two questions the board asked in production: why a finished card could not report
that it finished (RUFU-1169, 2026-12-01: four valueless schema refusals, then a session death with a
complete step ledger), and who re-admits a card each `fn_task_done` arm can leave behind. The measured
reading is the code itself: `packages/engine/src/executor/completion-vocabulary.ts` (the vocabularies
and the naming refusal), the fail-closed guard at the top of `execute` in
`packages/engine/src/executor/create-task-done-tool.ts`, and the claimant lanes named below.
-->

### `fn_task_done` closed vocabularies and post-mortem ownership (RUFU-1388)

`fn_task_done` carries three closed vocabularies: `outcome` (`completed | blocked`), `obstacle`
(`outside-worktree | inside-worktree`), and `recommendations[].category` (`improvement | feature | bug |
other`). Every one of them is refused at the layer that can NAME its admissible values: the tool returns
a refusal whose text lists the accepted set and the repair, so a near-miss costs one self-correcting
retry. None of them is declared as a schema union of literals: that shape compiles to `anyOf: [{ const: ... }]`,
whose rejection text from the third-party argument validator (`@earendil-works/pi-ai`,
`validateToolArguments`) is "must be equal to constant" repeated per arm with no value named - the exact
message that killed the RUFU-1169 executor session. The declared parameter schema therefore carries plain
strings with the admissible set spelled into each description, a fail-closed guard in `execute` refuses
any other value before the blocked branch and before every completion gate (an off-list `outcome` can
never fall through to a completion claim; an off-list `obstacle` can never silently behave as
`inside-worktree`), and a structural ratchet test
(`packages/engine/src/__tests__/executor-task-done-schema-ratchet.test.ts`) refuses any future
`anyOf`/`const`/`enum` node below the declared parameters so the class cannot re-open.

**Post-mortem ownership.** Every state an arm of this tool can leave a card in has a named claimant. No
argument-shaped rejection is an exception: a vocabulary refusal writes nothing, leaves the card exactly
as it was, and the session owner below remains the claimant.

| Post-mortem shape | Named claimant (file measured) |
| --- | --- |
| (a) Vocabulary/gate refusal returned to the session; card untouched | The executing session itself retries; a session that keeps failing is owned by the `fn_task_done` retry ladder, `MAX_TASK_DONE_SESSION_RETRIES = 3` in `packages/engine/src/executor/run-implementation.ts` |
| (b) Accepted honest-blocked park with `blockedBy` (`failed` + `BLOCKED:` error) | Dependency recovery requeues it when the named dependency completes; operator Retry (`fn_task_retry`) is the manual door |
| (c) Accepted honest-blocked with empty `blockedBy` (`needs-replan`) | Triage replan rediscovery re-admits the card |
| (d) Accepted `outside-worktree` freeze or `operatorClose` park (`externalBlock` fence; the fence, not `status`/`paused`, is the source of truth per AGENTS.md RUFU-648) | Operator Retry on the Blocked panel is the only door; agent retries and unpauses refuse |
| (e) Session ends with no accepted `fn_task_done` at all | First the retry sessions (`MAX_TASK_DONE_SESSION_RETRIES = 3`, `run-implementation.ts`, terminal message "Agent finished without calling fn_task_done (after N retries)"), then the requeue budget `MAX_TASK_DONE_REQUEUE_RETRIES = 3` (`handleImplicitTaskDoneRefusal` in `packages/engine/src/executor/task-done-refusal-handler.ts`) |
| (f) All-steps-done card stranded in a planner lane | `recoverStrandedCompletedTodoTasks` in `packages/engine/src/self-healing.ts`; its candidate guards are the paused/executing checks, the all-steps-done/skipped predicate, skip-bypass taint, a set `task.error`, the `STRANDED_COMPLETED_TODO_ACTIVE_STATUSES` veto (which deliberately does NOT contain `blocked`), the refresh-status check, the per-workflow hold-column match, and in the promotion loop the failure-provenance guard and the post-merge evidence fence |

### Hard Failures vs Revisions

Not all workflow failures are revision requests:

- **Revision requested**: Implementation needs changes → routes back to the executor for a fresh remediation pass. For the pre-merge gates (Code Review, Browser Verification) the card is sitting in `in-review` while the gate runs, so the paired remediation node (`code-review-remediation` / `browser-verification-remediation`) moves it back to `in-progress` on entry.
- **Hard failure**: Treated as remediable until retries are exhausted; the executor injects feedback and sends the task through `todo → in-progress` for a fresh remediation pass

#### Pre-merge hard failure remediation flow

For pre-merge gate hard failures, the graph executor drives remediation through the executor primitives (gate-mode nodes):

1. Retry the failing check up to `MAX_WORKFLOW_STEP_RETRIES` within the same execution lifecycle
2. On retry exhaustion, add a steering comment with failure details and inject a `Workflow Step Failure` section into `PROMPT.md`
3. Reopen the terminal verification/delivery suffix plus the nearest preceding implementation step (`pending`) so the resumed pass can address feedback without discarding unrelated completed work
4. Schedule `todo → in-progress` after guard unwind, triggering a fresh executor remediation run that must complete every reopened step before the workflow step re-evaluates

Tasks are not *parked* in `in-review` for this remediable path unless additional terminal failures occur — they pass through it. The pre-merge review gates run with the card in `in-review` (which is what surfaces the running step as a card badge on the board), and remediation moves it back to `in-progress`; the card only stays in `in-review` when a terminal failure blocks the merge gate.

A positive diff-domain approval binds the tree its own lane finished reviewing. If that lane fast-forwards its checkout to make an inline fix, it re-captures only its own fingerprint and commit identity after re-reviewing the final tree; no other lane receives that approval. A singular stale-content refusal seeds an idle-guarded fresh graph review of current content for the oldest stale required lane. Non-fast-forward or unreadable Git evidence, non-approval verdicts, plan-domain reviews, unavailable routes, active continuations, and already-current lanes all refuse rather than weakening merge admission.

Because `in-review` carries no WIP trait, a card releases its concurrency/worktree slot while a review gate runs, even though its agent and checkout are still live. The pool can therefore be full when the remediation node crosses back into `in-progress`, and capacity is enforced in-transaction and is never bypassable — so that move can be rejected. The workflow column boundary treats a capacity rejection as a **park, not a failure**: the run unwinds cleanly, the card keeps its failed pre-merge gate result and its worktree, and the next graph run retries the crossing once a slot frees. Non-capacity rejections (invariant violations) still surface as real errors.

## Workflow Interpreter Dual-Observe (retired parity instrumentation)

The workflow interpreter dual-observe seam is retired. `experimentalFeatures.workflowInterpreterDualObserve` is now inert: runtime feature helpers force it OFF even when stale persisted settings contain `true`, and Fusion must not invisibly re-enable shadow interpreter observation.

- **Flag:** `experimentalFeatures.workflowInterpreterDualObserve` (retired; forced OFF)
- **Mode:** strict no-op (no shadow run, no parity audit records)
- **Historical behavior:** earlier rollout builds compared legacy and interpreter observations plus comparable run-audit slices and emitted the parity audit records below

Historical run-audit events in the `database` domain:

- `workflow:parity-observed` — emitted for an enabled parity check with `metadata.agree`
- `workflow:parity-drift` — emitted when parity differed (or shadow execution failed), carrying `metadata.diffs`

The parity contract is exported from `@fusion/core` (`compareWorkflowRunObservations`, `compareWorkflowRunAudits`) and produces deterministic drift reports shaped as `{ agree, diffs[] }`, where each diff includes field name, legacy/interpreter values, category, and severity.

Authoritative cutover now depends on existing/current parity summary evidence, not on re-enabling dual-observe. The interpreter may become authoritative only when the separate `experimentalFeatures.workflowInterpreterAuthoritative` flag is ON and the cutover-readiness guard sees a populated parity summary with enough observed runs, zero summary drift, and zero unresolved parity reports.

#### Self-healing recovery for parked review tasks

If a task is found in `in-review` with failed pre-merge workflow results and no active executor, self-healing ordinarily auto-revives it by replaying the same remediation send-back flow. A terminal failed **pre-merge review** result with no verdict is distinct: it is treated as a lost review dispatch, and the engine re-seeds that exact review node through its idle continuation fence instead of requesting implementation remediation or clearing merge state. This bounded recovery runs only for singular, auto-merge-eligible, unpaused cards with no active continuation or merge owner; it retains the failed result and its findings until the fresh review records a real result. A singular task uses its task worktree; a workspace task uses the acquired sub-repository worktree selected by the failed repository review outcome. Recovery is checkout-unavailable only when neither a singular worktree nor a usable acquired sub-repository worktree can be resolved. Generic optional gates use the resolved workflow/project budget; built-in Plan Review and most Code Review groups are unbounded unless workflow settings or node config set a numeric cap. Compound Engineering's Code Review node supplies a two-pass cap.

Self-healing only triggers the recovery probe; it does not charge the revision allowance itself. The remediation producer publishes executable named Fix work or one trailing replay together with the keyed attempt entry and `postReviewFixCount` increment in one project-scoped durable transaction. Sterile probes, duplicate pending work, refused or superseded rounds, and convergence-only escalation consume nothing. An exhausted producer preserves the existing append-only ledger exactly—without a reset, refund, or reopened budget—and leaves the failed gate merge-blocking. If scheduling or status cleanup fails after publication, the paired work and charge remain durable; the failed gate occurrence is recorded with that commit, so a later retry can resume the exact pending handoff without appending or charging again. A replacement review occurrence, lane change, pause, or task-level auto-merge hold invalidates that resume and leaves the newer lifecycle state untouched.

Project-level `autoMerge: false` gates **merge admission**, not pre-merge remediation: Plan Review replans, Code Review/optional-gate fixes, required-artifact recovery, and failed-step revival remain available for shared-branch members and standalone tasks. Only an operator-authored task-level auto-merge Off fences those remediation seams. Every such hold or revision-budget refusal is recorded on the task; when a fire-and-forget remediation node cannot schedule after implementation is complete, the card stays visibly parked in its resolved review lane with its merge blocker rather than bouncing back to planning.

<!--
FNXC:WorkflowOptionalStepFix 2026-06-26-17:05:
Enabled PRE-merge optional-group REVISE findings should be acted on before review/merge when the executor is still in the graph run. The producer commits executable remediation and its keyed/aggregate charge together before scheduling `sendTaskBackForFix`; exhausted budgets preserve the older advisory/gate behavior so optional advisory gates remain ultimately non-blocking.

FNXC:WorkflowOptionalStepRevisionBudget 2026-06-27-12:55:
Workflow authors can override the global optional-step remediation budget per optional-group via `maxRevisions`, including `"unbounded"` for loops that should continue until the step approves. Document both inline executor and self-healing semantics because they must resolve the same budget for parked review recovery.

FNXC:WorkflowOptionalStepFix 2026-06-27-22:51:
A post-verdict bounce from Code Review or Browser Verification must not reopen only a trivial trailing documentation step. The next executor pass reopens the actionable implementation step plus terminal verification/delivery steps, completes them to `done`, and only then lets the optional group re-evaluate across both in-progress and in-review bounce sources.

FNXC:WorkflowRemediation 2026-07-03-20:10:
Retryable graph failures at explicit remediation nodes (for example `code-review-remediation` returning `remediation-not-scheduled` after restart-local context is gone) should not strand tasks in `in-review` with `status:"failed"`. Live executor handling and self-healing both classify the durable failed pre-merge step result and send the task through the existing remediation bounce. A workspace task's acquired sub-repository checkout satisfies this requirement; "missing worktree" means that neither a singular worktree nor any resolvable acquired sub-repository checkout exists. Numeric caps, pauses, unavailable checkouts, and auto-merge-disabled rows remain operator-actionable.
-->

During a live graph run, an enabled **pre-merge** optional step that returns `REVISE` (including the built-in **Code Review** / `code-review` and **Browser Verification** / `browser-verification` groups) sends the task back to the executor for a fix pass before the graph continues to review or merge. The workflow graph restarts on the next executor pass, re-launches task execution, and reopens the terminal verification/delivery suffix plus the nearest preceding implementation step so the verdict-demanded fix can be made rather than merely replaying a trivial trailing step. The optional step re-runs only after the executor drives those reopened steps back to `done`; the cycle repeats until the step returns `APPROVE` / `APPROVE_WITH_NOTES` or the resolved revision budget is exhausted. Generic optional gates use the workflow/project `maxPostReviewFixes` value (built-in default: 10 fix passes). Built-in Plan Review remains `"unbounded"` behind `planReviewReplanCap`. Standard built-in Code Review defaults to three remediation rounds, while Compound Engineering authors a two-pass cap; `codeReviewMaxRevisions` or a node's `config.maxRevisions` may override those defaults. The aggregate `postReviewFixCount` remains for dashboard visibility, but budget checks count attempts per workflow-step key so Plan Review, Code Review, and Browser Verification do not consume each other's caps.

### Severity-gated review verdicts

Revision budgets bound a remediation loop; they do not make it converge. The **blocking severity** gate shapes it at the source: a review-kind gate's `REVISE` only blocks when it carries at least one finding at or above the review kind's threshold (`planReviewBlockingSeverity`, default `high`/P0+P1; `codeReviewBlockingSeverity`, default `critical`/P0). A `REVISE` whose findings are all below the threshold is recorded as `APPROVE_WITH_NOTES`, the task proceeds, and the findings are written into PROMPT.md as a non-blocking `## Review Advisory Notes` section so the implementer still sees them.

The gate **fails closed** and only ever relaxes a verdict:

- a `REVISE` with no structured `findings` at all (prose-only, custom, or older reviewers) still blocks;
- a `REVISE` carrying any finding that omits `severity` still blocks;
- an `APPROVE`/`APPROVE_WITH_NOTES` is never promoted to a block, whatever its findings say.

Set either setting to `any` to restore the previous behavior where every `REVISE` blocks. The built-in Plan Review and Code Review prompts request the structured findings schema, define severity as P0/P1/P2 by consequence, instruct reviewers to omit nits entirely rather than file them as low-severity findings, and use an incremental re-review contract that forbids introducing new non-blocking findings as grounds for another round. Remediation instructions render findings grouped by priority — P0 must fix, P1 fix or explicitly decline with a rationale, P2 optional. Findings marked `resolved-in-review` or `superseded` are audit receipts: they never block, become advisory notes, or enter remediation priority lists; remediation shows them only in an explicit do-not-redo block, and the Review tab plus revision route do not allow them to be selected.

Remediation now also **preserves the implementation session**: a review bounce keeps `task.sessionFile`, so the next round continues the same conversation instead of re-reading the repository and re-deriving the change it just wrote. The resume prompt directs the agent to re-read PROMPT.md, which is where the new findings were written. Paths that genuinely need a fresh session (context overflow, stale continuation, worktree reacquisition, task-done refusal) still clear the session explicitly at their own site, and the resume guard re-validates the persisted worktree before reopening.

The same resolved per-step budget is used by self-healing when it revives an `in-review` task that is parked with a failed pre-merge workflow result. If the failed step's IR cannot be resolved, self-healing falls back to `maxPostReviewFixes` so existing behavior is preserved. `"unbounded"` relies on the optional step eventually approving; a step that always returns `REVISE` will continue cycling until a human intervenes or another guard (pause, worktree/lease, auto-merge policy, dependency blocker) stops recovery. The remediation instructions show `attempt/unbounded` and unlimited remaining retries for this policy rather than a misleading legacy `3/3` label. When the budget is exhausted or disabled, behavior falls through to the prior semantics: advisory results remain non-blocking and gate failures remain failed/parked.

Post-merge optional groups never trigger this send-back path because merge has already happened; their failures are recorded/logged as non-blocking post-merge results.

Advisory failures are intentionally excluded from merge blocking and self-healing auto-revive after a task is already in review; their live-run fix pass is only the bounded pre-review remediation described above.

#### Review-lane bypass (operator escape hatch, FN-7720)

Self-healing recovery re-runs the *same* dispatch that produced a failed pre-merge review step. When that step failed for infrastructure reasons rather than a genuine `REVISE` verdict — the leading real-world cause being the `(no feedback captured)` no-verdict dispatch defect (Runfusion/Fusion#1946) — recovery keeps re-running the defective dispatch instead of unblocking the card. For that situation, Fusion exposes a supported, audit-logged **review-lane bypass** primitive so a privileged operator can advance the card without waiting on the underlying engine fix:

- **Store primitive:** `TaskStore.bypassFailedPreMergeReviewStep(id, { reason, actor })` in `@fusion/core`.
- **Dashboard:** `POST /tasks/:id/bypass-review` (requires a body `{ reason }`), and a **Bypass failed review** / **Bypass unrun review gate** action in the task-detail `Actions` menu. It renders on the three hosts that wire the handler: `TaskDetailModal` in the modal overlay, `TaskDetailContent` inside App's popped-out floating task windows, and `TaskDetailContent` in the right dock. Board and list card `⋯` menus never show it — `TaskCard`, `ListView`, and `WorktreeGroup` deliberately omit the handler, keeping this policy-gated escape hatch to one canonical surface. Since RUFU-179 the item renders from the server-derived `task.reviewBypass` capability — hydrated on every read path (detail, board list, modified-since, search) by the same derivation the store's primitive applies to itself — so it appears exactly when the card sits in a review lane of its workflow, is **not operator-held** (`paused` AND `userPaused`; an engine-originated park keeps the hatch — see below), and either the most recent pre-merge result failed — including a remediation-archived carrier whose pre-archive status was a failure (FN-295) — (failed copy) or an enabled required pre-merge gate never ran (unrun copy). The menu can no longer offer what the store would refuse, nor hide what it would accept; the operator must type a reason before it fires.
- **Dashboard:** when that item is *absent*, the absence now speaks. Since RUFU-583 the read path also ships `task.reviewBypassDecline` (`{ reason, workflowStepId? }`), and the same Actions area carries exactly one line naming which class refused the waiver — the operator's own hold, a column that is not one of this workflow's review lanes, no gate that is refusing, a post-merge gate not yet owed, a multi-repository card whose per-repository evidence one waiver cannot stand in for, or a workflow definition the board could not read. It is a plain explanation line, never a menu item, never a disabled shell, and it changes nothing about acceptance: what the store accepts is still exactly what the capability names. Class list, per-class copy, and owning tests: "Review bypass capability signal" in `docs/task-management.md`.

<!-- FNXC:ReviewBypassDecline 2026-11-17-18:13 (RUFU-583, folded from RUFU-243): every refusal above used to be an absence the operator had to reverse-engineer, including the unreadable-workflow class that no reasoning from the card could produce. -->
- **Dashboard:** `POST /tasks/:id/bypass-review` (requires a body `{ reason }`), and a **Bypass failed review** action in the Task Detail actions menu — shown only when the task is `in-review` and carries a failed pre-merge review step or an archived remediation carrier whose pre-archive status was a failure. The operator must type a reason before it fires.
- **CLI / pi extension:** `fn_task_bypass_review` (params: `id`, required `reason`). This tool is registered **only** on the CLI/pi-extension operator surface — it is never exposed to executor, reviewer, or triage agent tool lists, so autonomous task execution cannot self-bypass a review it failed.

**A reason is always mandatory** and every bypass is audit-logged (actor, timestamp, reason, and the prior step status it superseded) via a `task:bypass-review` run-audit event plus a task log entry.

The bypass targets the **most-recently-completed failed pre-merge** `WorkflowStepResult` (any lane — Code Review, Code Review Remediation, Plan Review, Browser Verification) or an archived remediation carrier whose pre-archive status was `"failed"` or `"advisory_failure"` (FN-295). It rewrites the selected result in place: `status` becomes `"skipped"` (a terminal, non-blocking value `getTaskMergeBlocker` does not match), and the result is stamped with `bypassedBy`, `bypassedAt`, `bypassReason`, and `bypassedFromStatus` — for an archived carrier that status records the honest pre-archive status while the archive provenance stays intact, and a plain failed result records its prior `"failed"` status — plus `bypassedFromVerdict` when one was present. An archived carrier without this audited waiver still blocks merge until it is bypassed here or self-healing restores it as another gate's remediation collateral. If an enabled required pre-merge group has no result at all, the same operator bypass records a new skipped result with `bypassedFromStatus: "absent"` — and since RUFU-179 the dashboard menu offers this shape under its own **Bypass unrun review gate** copy; before that the store accepted it but only the CLI/pi tool could reach it, leaving GUI operators with no escape from an unrun-gate merge block. **The bypass never fabricates a reviewer `verdict`** (no synthetic `APPROVE`) — it is an honest record that the gate was overridden, not that the change was reviewed and approved. `fn_workflow_step_resume` remains pending-only and directs an archived failure carrier to the bypass instead.

**The resume hatch follows the same pause rule (RUFU-219).** `fn_workflow_step_resume` refuses only an **operator hold** — `paused` AND `userPaused`, tested by the same `isOperatorPausedForOperatorEscapeHatch` predicate the bypass uses — and is blind to `pausedReason`. An engine-originated park (stall-deadlock, graph-failure park, retry/budget exhaustion, `external-block` freeze) does **not** refuse resume: a park freezes automation while leaving the operator's hand on the card, and a parked card with a wedged `pending` gate is exactly the card that needs the lever. Resuming a parked card keeps it parked — no unpause, no move — and clears no merge blocker: the fresh `failed` carrier still refuses the merge door until the operator bypasses it or the gate re-runs.
The bypass targets the **most-recently-completed failed pre-merge** `WorkflowStepResult`, or an archived remediation carrier whose pre-archive status was `"failed"` or `"advisory_failure"`. It rewrites the selected result in place to `status: "skipped"` and stamps `bypassedBy`, `bypassedAt`, `bypassReason`, and `bypassedFromStatus`; for an archived carrier that status records the honest pre-archive status while the archive provenance remains intact. An archived carrier without this audited waiver still blocks merge. If an enabled required pre-merge group has no result at all, the same operator bypass records a new skipped result with `bypassedFromStatus: "absent"`. **The bypass never fabricates a reviewer `verdict`** (no synthetic `APPROVE`) — it is an honest record that the gate was overridden, not that the change was reviewed and approved. `fn_workflow_step_resume` remains pending-only and directs an archived failure carrier to the bypass instead.

A bypass is refused when the failed result contains any open finding, including a no-verdict result carrying a genuine critical finding. Those cards must take the fenced re-review recovery and remain merge-blocking until a fresh valid approval is persisted. A failed no-verdict result with no open findings may still use the existing audited operator escape hatch; automatic recovery never invokes it.

The same audited waiver is what unlocks a **manual terminal close**: a human-attributed move into a `complete`-trait column refuses when a required gate has no approving evidence (`gate-evidence-missing`), and the store accepts a `skipped` row as evidence **only** when it carries `bypassedBy` — so bypassing the gate here is also what lets an operator drag the card to `done` (RUFU-406). A `--force` board override is not that waiver; it skips only the content-integrity guards.

The bypass clears **only** the relevant pre-merge merge-blocker reason. It does **not** touch any other `getTaskMergeBlocker` condition: a paused task, incomplete steps, a blocking task status, or a still-`pending` pre-merge step all continue to block exactly as before. It also does not itself move the task to `done` or force a merge — an `autoMerge:false` task remains terminal-until-human-merge after the bypass, same as before (FN-5147). Because the bypassed step's `status` is no longer `"failed"`, self-healing's recovery sweep (`recoverReviewTasksWithFailedPreMergeSteps`) no longer selects it for re-dispatch. A forced promotion that explicitly waives Plan Review records its own skipped planning-gate result; legacy adoption likewise does not backfill resultless pre-merge groups after review. Recovery scanners keep their legacy blocker query so they can still find resultless-blocked cards and route them back to the graph gate.

<!--
FNXC:ReviewLaneBypass 2026-09-11-00:18:
RUFU-218: the admission condition above used to read "is not paused", and the store threw
`Cannot bypass review lane for <id>: task is paused` for any `paused` flag. That conflated two pauses
that mean opposite things. An engine-originated park — a graph-failure park, a stall-deadlock park, a
mission-autopilot hold, or an outside-worktree `external-block` freeze — freezes automation while leaving
the operator's hand off the card, and it is the dominant state of a wedged review card, so the gate was
refusing the hatch on precisely the cards built to need it (live repro: RUFU-204, whose stall banner named
the gate to bypass while every surface hid it). Admission is now `isOperatorPausedForOperatorEscapeHatch`
(`paused === true && userPaused === true`; RUFU-219 gave the predicate this hatch-neutral name when
`resumeWorkflowStep`'s pause gate became its second consumer — an engine park is not a hold on EITHER
hatch), shared by the read-path hydration and the store so the menu
and the API still agree; `pausedReason` is deliberately unread because those sinks park without writing
one. The refusal for a real hold keeps its byte-identical message — RUFU-218 narrowed who reaches it, not
what they are told.
-->

**A parked card stays parked (RUFU-218).** Because an engine park no longer blocks admission, a bypass can now land on a parked card, and lifecycle containment still applies: the operation mutates only the bypassed step-result row. It performs no unpause, no move, and no merge, so the card keeps `paused: true` and remains merge-blocked by `getTaskMergeBlocker`'s paused condition — alongside every other condition it already carried — until the operator retries it or unpauses it. The bypass clears the wedged gate, never the pause. The `external-block` freeze is the case most likely to be mistaken for an operator hold: alongside the pause it stamps `status: "blocked"`, but that status is not a `BLOCKING_TASK_STATUSES` member, so the merge door stays shut on the `paused` condition alone — which the bypass does not touch — together with the `externalBlock` record the operator must clear or retry.

## Viewing Results

<!--
FNXC:WorkflowStepResults 2026-06-26-15:00:
Results now live on `task.workflowStepResults` (written by the graph executor, keyed by optional-group node id). The persisted `status` union is pending/passed/failed/advisory_failure/skipped; the UI derives a `running` display state from a `pending` entry with `startedAt` and no `completedAt`.
-->

Gate results are recorded on the task's **`workflowStepResults`** field (`WorkflowStepResult[]`), written by the graph executor and keyed by the optional-group node id. Each entry carries `status`, optional `verdict`, `notes`, `output`, and `phase`. Verdict-carrying prompt reviews persist a non-empty rationale mirrored in `notes` and `output` whenever the reviewer supplies or repairs one; legacy rows may still lack both. The unified progress bar and the Workflow tab read this field directly.

<!--
FNXC:WorkflowStepResults 2026-07-09-01:10:
FN-7727: a self-healing recovery re-run of a failed pre-merge review node
(code-review, plan-review, browser-verification) re-executes the SAME
`workflowStepId` in place. Every recorder now upserts through the shared
`upsertWorkflowStepResult` core helper (`packages/core/src/workflow-step-results.ts`),
which snapshots a replaced `failed`/`advisory_failure` entry into the new
entry's `priorAttempts` (bounded, single-level, oldest-dropped) instead of
silently overwriting it. `priorAttempts` is READ-ONLY history: self-healing
recovery selection, `getTaskMergeBlocker`, and progress/timing all read only
the current (latest) entry and never inspect `priorAttempts`.
-->

A step re-executed after a prior failed attempt (most commonly via self-healing's `recoverReviewTasksWithFailedPreMergeSteps` recovery sweep) preserves that prior attempt's `output`/`notes`/`verdict`/timestamps in a bounded `priorAttempts` array on the surviving entry, rather than losing them. This history is read-only — it never affects merge-blocking, recovery selection, or progress computation — and is surfaced in the task-detail Summary tab as a collapsed "previous failed attempts" disclosure when present.

The persisted `status` values are `pending`, `passed`, `failed`, `advisory_failure`, and `skipped`. The verdict→status mapping is: `APPROVE` / `APPROVE_WITH_NOTES` → `passed`; an advisory `REVISE` (success outcome) → `advisory_failure` (non-blocking); a gate `REVISE` or hard failure → `failed`. The UI derives an additional **`running`** display state from a `pending` entry that has a `startedAt` and no `completedAt`. Advisory failures (`advisory_failure`) are shown as polish feedback and never block merge; only `failed` blocks.

Workflow status is visible in multiple places:

- **Task cards**: gate checks are shown after normal implementation steps in the step list; each workflow row uses the compact `workflow` badge label (while still retaining pre/post-merge styling semantics) and progress counts include both implementation and workflow checks
- **List view (desktop + mobile)**: progress labels/bars use the same unified step model as task cards
- **Task detail modal**: includes a **Workflow** tab when workflow data exists

In the Workflow tab, you can inspect:

- pending/running/passed/advisory_failure/failed/skipped status
- outputs/findings
- timing metadata

### Output Rendering

Workflow step outputs support both markdown rendering and plain text modes:

- **Markdown mode** (default): Renders output with proper markdown formatting including tables, code blocks, lists, and GFM extensions (task lists, strikethrough, etc.)
- **Plain mode**: Shows raw text without markdown interpretation

Toggle between modes using the "Markdown"/"Plain" button that appears when an output is expanded.

### Expanded Output Viewer

For long outputs, click the expand icon (maximize) to open a larger viewer modal. The expanded view:

- Displays the full output in a modal overlay
- Supports the same markdown/plain toggle as the inline view
- Closes via the X button, backdrop click, or Escape key
- Syncs with the current render mode of the step

This makes it easier to read structured markdown output and long logs.

### Prompt-mode Structured Verdict Contract

Prompt-mode workflow agents should emit a trailing JSON object:

`{"verdict":"APPROVE|APPROVE_WITH_NOTES|REVISE","notes":"..."}`

- `verdict` and non-empty human-readable text are persisted on `WorkflowStepResult`; surrounding reviewer prose or finding titles are recovered before one bounded same-session note request is attempted. If the request remains empty, fails, or times out, deterministic engine narration states the verdict and the fixed failure reason without fabricating reviewer rationale. Repair attempts emit bounded `task:review-notes-repaired` telemetry.
- Script-mode steps have no live session for note repair; workspace script reviews use deterministic engine narration when they produce no text.
- Backward compatibility remains only in the fail-safe direction: `REQUEST REVISION` or an explicit prose `REVISE` line may request changes, but approving prose never grants approval.
- If neither structured JSON nor fail-safe revision prose can be interpreted, the live reviewer receives one bounded verdict-only request. A response that still has no verdict is recorded as `malformed`, and the optional-group result is terminally `failed` even for an advisory gate.

### No-Verdict Gate Failure Diagnostics

When a review gate ends `failed` without any verdict and without reviewer output, the recorded `WorkflowStepResult.output` is synthesized. The synthesis has one contract: **the recorded output must never be indistinguishable from the record's own status.** A failed record already says `status: "failed"`; an `output` that repeats the word `failed` restates a field and names no cause, which is what made one card's six consecutive full review runs (`16–20` minutes each) read byte-identically.

Cause precedence, in order:

1. **Session error text** — a non-empty `node:<templateNodeId>:error` (or any `*:error`) value on the node's `contextPatch` wins verbatim. This is the only carrier for a real cause, and the custom-node boundary publishes it for *returned* failed gate results as well as thrown handler errors, so a provider `502` or a step timeout reaches the durable row instead of dying at the mapping seam.
2. **A genuine categorization** — a non-empty failure `value` such as `aborted`, `exception`, `malformed`, `advisory_failure`, or `plugin-node-handler-error` is recorded as the cause. The deny-list is exactly the bare status word (`failed`), never a vocabulary: legitimate categorizations keep flowing through.
3. **An authored caller sentinel** — Plan Review's hard-failure sentence (`"Plan Review failed before execution. Re-run triage to revise PROMPT.md before implementation continues."`) is returned unchanged when no real diagnostic exists, so its pre-merge fix `feedback` stays byte-identical.
4. **The explicit no-cause sentence** — when none of the above exists, the record says so and names the position in the automatic re-run budget:

```
<Gate Name> failed before producing a verdict: no cause detected (attempt N of 4; automatic re-run budget: R of 3 left)
```

Once the automatic re-runs are spent the clause reads `automatic re-run budget exhausted`. `N` comes from counting the consecutive no-verdict failures already on the gate's row (the current row plus its bounded `priorAttempts`, newest-first, stopping at the first row that settled the gate by another route — an authored verdict, a `passed`, or an operator `bypassedBy` waiver), so the number names the current episode rather than the gate's lifetime. A superseded or remediation-archived death counts, because it consumed a real dispatch; an in-flight pending lease does not. With no record context at all the sentence degrades honestly to `no cause detected (attempt count unavailable)` rather than inventing `attempt 1`.

**Budget ownership — what is enforced versus what is displayed.** The displayed denominator is the same constant the automatic lanes enforce; nothing introduces a second number:

| Route | Budgeted? | Authority |
|---|---|---|
| Automatic re-seed of an **unrun** required gate (RUFU-217) | Yes — but by class: a `missing` gate spends **no** rerun marker (it has no verdict to be without), while a `verdict-less` gate in this same lane spends `MAX_VERDICTLESS_GATE_RERUN_ATTEMPTS = 3` re-runs per gate per episode | `rerouteUnrunPreMergeGateToReview` in `packages/engine/src/merge/pre-merge-gate-reseed.ts` |
| Automatic re-seed of a **`missing`** gate whose own re-seeded review dispatches keep dying before they speak (RUFU-1258) | Yes — `MAX_UNREPORTED_PRE_MERGE_GATE_DISPATCHES = 3` **per gate per operator episode**, charged only on dispatches this module's own seed created (run-id provenance) that reached a terminal death `lastError` while the gate authored **no report afterwards**. Nothing else is charged: an in-flight row, a `succeeded`/`cancelled`/`exhausted` row, a reclaim, a `null` or foreign `lastError`, the graph's own run-id family, the restart-stage family, and any row at or before the gate's last report. The bound is shared across both re-seed provenances (3 total, not 3 + 3) and is deliberately **not** keyed on `state = 'failed'`, because a required `REVISE` closes the identical row — a state-keyed charge bills evidence-producing rechecks. At the bound the seed refuses with `unreported-dispatch-budget-exhausted` and the card's History states the gate, the count against the bound, and the remedy; no park, pause, or notice is authored here | `countUnreportedPreMergeGateDispatches` / `preMergeGateReportInstantMs` in `packages/engine/src/merge/pre-merge-gate-reseed.ts`, narrated by the graph-failure sink in `packages/engine/src/executor/handle-graph-failure.ts`. It complements RUFU-588's rate bound (`MAX_MERGE_GATE_REROUTES_PER_WINDOW` accepted seeds per rolling 15 minutes, then a park): a loop slower than the window — production measured one dead dispatch every ~13 minutes — never reaches a rate ceiling, so only an evidence-keyed count can end it |
| Automatic re-seed of a **verdict-less failed** gate (idle review-lane recovery, graph-failure sink, merge-queue admission deferral) | Yes — the **same** marker budget as the row above, deliberately shared so total re-runs of one crashing gate are bounded across both lanes (3 total, not 3 + 3). Its dead dispatches also feed the unreported-dispatch count above, so two lanes cannot each hand the same dying gate three more sessions | `rerouteFailedNoVerdictPreMergeGateToReview` → `seedPreMergeReviewIfIdle` (counter added by RUFU-449, read from the durable row by RUFU-452) |
| Reviewer-lane dispatch sweep | Yes — its own `unfinishedAttempts >= DEFAULT_REVIEW_MAX_ATTEMPTS = 3` park; engine-loss, lane-capability refusals, and the no-usable-model reviewer-run witness (RUFU-916) are exempt so a card is never parked for attempts it never got. A card whose whole lane died on the provider's 400 "Model is unavailable" outage is deferred on a durable exponential re-probe (BASE 15 min, CEILING 4 h) derived from the ledger rows' own timestamps, announced once per episode window on the card, and counted through `task:review-no-usable-model` | `packages/engine/src/scheduling/review-dispatch-sweep.ts`, witness in `packages/core/src/task-store/reviewer-run-ledger.ts` |
| Automatic re-seed refused because **another continuation holds the gate slot** | Yes — `MAX_CONTINUATION_HOLD_GATE_RERUN_ATTEMPTS = 3` strikes per gate, one per **distinct holder**, so one abandoned holder is one line and a new holder starts a new strike; owned waits cost nothing | `resolveContinuationHoldHolder` / `recordContinuationHoldRefusal` in `packages/engine/src/merge/pre-merge-gate-reseed.ts` (added by RUFU-490, on top of the RUFU-452 counter and sharing its one memoized durable-log read) |
| Explicit operator Retry (`POST /api/tasks/:id/retry`) | Opens a **fresh episode**: strikes are counted from the newest operator-opened episode marker, so the restart re-arms both re-seed lanes together, and the unreported-dispatch count restarts from the same `Retry requested from dashboard (` History line. It buys at most 3 further runs and then stops and reaches the operator again — it outranks the spent episode, it does not remove the bound. No automatic lane may open an episode. | `openVerdictlessGateRerunEpisode` and `openContinuationHoldRerunEpisode` (only `restartTaskStage` writes them; the hold opener runs only for a discarded gate whose hold ledger actually held a line); `operatorRestartEpisodeFloorMs` reads the same line for the evidence-keyed count |

**What the operator reads when the hold ledger is spent (RUFU-490).** A card whose review gate cannot run because something else holds its continuation slot shows at most **four** new History lines per operator episode: one `hold N of 3` line per distinct holder, then one exhaustion line naming the holders and telling you to retry the card or run the gate by hand. A holder that is merely waiting quietly (it holds a lease, carries a wait reason, has a retry scheduled, or its row is younger than 30 minutes) produces no strike at all, so a healthy card's History stays clean. Three distinct abandoned holders means the engine kept finding a continuation nobody was serving; the exhaustion line names which nodes held the slot, which is the fact to act on — start the agent that owns the card, or use Retry to re-seed the gate. Choosing **Retry** re-arms the ledger for the gates it discards, so the bound costs an operator at most four lines per episode, never one line per poll.

The row-level count and the lane's wording are two framings of one envelope: the lane says `rerun N of 3`, while the row counts the initial attempt too, so at exhaustion the row carries four no-verdict deaths and reads `attempt 4 of 4; automatic re-run budget exhausted`. The streak-derived number is a **display** signal; the enforcement source of truth stays the durable marker count. Deliberate operator restarts therefore inflate the displayed attempt number on purpose — an `attempt 6 of 4` line means "more people tried than the automatic envelope allows", and the display never under-reports. The walk is also bounded by `MAX_WORKFLOW_STEP_PRIOR_ATTEMPTS = 5`, so the visible attempt number saturates once the row holds the current death plus five archived ones, rather than growing without limit; it exists to tell the operator the envelope is gone, not to be an attempt ledger.

The synthesis is `output`-only. `status` (`"failed"`), `verdict`, `verdictRequired`, edge routing, `priorAttempts` supersession, and eligibility for `latestFailedPreMergeStep` / the audited operator bypass (all of which select on `status === "failed"`) are unchanged by design — a diagnostic may be improved only by saying more, never by changing what a failure means. `aborted` on a top-level gate node produces no record at all: an engine-pause abort is intercepted before the recorder, because it is a re-entrant interruption rather than a gate failure (the optional-group surface has no such interception and does record it as a cause).

## Workflow Graph Executor

Workflow graph execution is the task lifecycle runtime. `TaskExecutor` pins `workflowGraphExecutor` for the run and unselected tasks resolve to `builtin:coding`.

Default node dispatch:
- `prompt` / `script` nodes with `config.seam` dispatch through workflow runtime primitives (`planning`, `execute`, `review`, `merge`, `schedule`, `step-execute`). The legacy `workflow-step` seam/primitive was removed in FN-7039 — quality gates are graph nodes now, and an IR node still declaring `config.seam: "workflow-step"` fails loudly rather than silently skipping.
- `optional-group` nodes run their template subgraph once when enabled for the task (per `enabledWorkflowSteps` plus workflow-authored `defaultOn`) and pass through when disabled; the executor records the outcome onto `task.workflowStepResults`
- `step-review`, `parse-steps`, `code`, `notify`, and PR nodes use their dedicated primitive/dependency adapters
- `gate` nodes evaluate context-key expectations or run configured executable checks

Traversal semantics:
- edge with no condition or `success` routes on success
- `failure` routes on failure
- `outcome:<value>` routes when the node result value matches exactly
- unsupported conditions throw `WorkflowIrError`
- per-node retries are bounded and deterministic
- terminal success requires every workflow-declared task-document artifact key (`ir.artifacts[].key`) to exist. No-artifact workflows keep the implicit `PROMPT.md` parse-step default and do not require a task document.

Coverage includes lifecycle ordering, primitive invocation, merge/file-scope failure routing, and downstream halt behavior for hard-cancel/recovery style failures.

### Workflow-native Cutover

`TaskExecutor.execute()` gives graph routing first claim. The graph runtime resolves a workflow selection, using `builtin:coding` for unselected/default tasks, failing closed for missing explicit custom workflows, and parking interpreter failures as workflow failures instead of re-running the old imperative lifecycle.

Authoritative node execution uses `WorkflowRuntimePrimitives`. The built-in coding workflow includes explicit planning and pre-merge gate nodes (as `optional-group` nodes such as `browser-verification`) before review/merge.

Reliability invariants preserved under authoritative mode:
- file-scope enforcement including `FileScopeViolationError`
- squash/file-scope overlap enforcement via `assertSquashOverlapsFileScope`
- `autoMerge: false` terminal-until-merged behavior in `in-review`
- `moveTask(in-progress → todo)` hard-cancel semantics without stray `userPaused` rebounds
- existing self-healing routing and fail-soft fallback behavior

The interaction backstop lives in `packages/engine/src/__tests__/reliability-interactions/workflow-interpreter-cutover.test.ts`.

### Published node error text

<!--
FNXC:ErrorThrowSite 2026-12-05-01:49:
RUFU-772 (implementation RUFU-773). A deployment recorded 75 cards failing Plan Review whose only
surviving record was `Plan Review failed before producing a verdict: Cannot read properties of
undefined (reading 'trim')` — 30 hours of container log held no stack frame, so no file or line could
be named and the cards were retried with no visible bound. The contract below is what makes "where did
it crash" answerable from the card, and `packages/engine/src/__tests__/error-throw-site-ratchet.test.ts`
is what stops the next `node:<id>:error` writer from quietly publishing a bare message again.
-->

When a graph node fails on a thrown value, the text it publishes on `node:<id>:error` is the original
`error.message` as an **exact prefix**, followed by a **bounded throw site** when one is available:
the first 4 `at ` frames of `Error.stack` (`MAX_THROW_SITE_FRAMES`), joined on one line with ` | `.
Composed by `errorTextWithThrowSite()` in `packages/engine/src/workflows/error-throw-site.ts`.

- The message must stay a prefix because this text is **classifier input**, not only display text:
  `failureValue` routing, `isSessionContentionError`, and the missing-worktree session-start
  extraction all pattern-match it, and the History action string `[pre-merge] Workflow step failed:
  <step>` is matched elsewhere in code. A message owned by one of those two exclusions is returned
  byte-identical with no frames appended.
- Where it surfaces: the step output, the card's History body, and `task.error`. The terminal
  diagnostic (`graph-failure-pure.ts`) whitespace-normalizes and truncates to
  `MAX_VISIBLE_GRAPH_NODE_ERROR_LENGTH` (1 000 characters), which is the existing bound — the helper
  itself never truncates.
- Where it must never appear: **run-audit metadata**, which carries ids, counts, and fixed enums by
  repo rule. That containment is pinned from the writer side — exactly the two modules that build
  frame-bearing node error text (`workflows/workflow-graph-executor.ts`,
  `execution/code-node-runner.ts`) may import the helper, and the ratchet fails if a third does.

Six publishers are **declared message-only exemptions**, each carrying its reason at its site and an
entry in the ratchet's allowlist. The reason classes are different and matter:

| Site | Reason class |
|---|---|
| `executor/run-graph-custom-node.ts`, raw-CLI gate arm (`cliErrorText`) | returned string from the CLI runner — no `Error` instance exists, so any frame written here would name a call stack that never happened |
| `executor/run-graph-custom-node.ts`, prompt/script mapping (`outcome.error`) | returned string from the step session — same reason |
| `executor/run-graph-custom-node.ts`, read-only-MCP metadata refusal | authored refusal sentence, not a caught value — no `Error` in hand, and the actionable remedy is already in the text |
| `workflows/workflow-graph-executor.ts`, `WorkspacePreparationError` hold | typed operator-actionable refusal — frames would name engine internals above a refusal whose remedy is a git action; the typed `value` plus the `workspacePreparation` payload carry the diagnosis |
| `workflows/workflow-graph-executor.ts`, `OverlapResumeSynchronizationError` hold | typed operator-actionable refusal — the published blocker task ids *are* the diagnosis |
| `workflows/workflow-graph-executor.ts`, `WorktreeBaseRefreshError` hold | typed operator-actionable refusal — `refresh.kind`/`refresh.detail` already name the actionable refusal |

The four frame-capable publishers are the post-loop node failure result, the completion-summary
degrade arm, the non-degradable `node-handler` extension catch, and the `type: "code"` runner catch;
each is asserted by a test that reads the published text and checks both the exact prefix and the
bounded frame count.

## Workflow Step APIs

<!--
FNXC:WorkflowStepCRUD 2026-06-26-15:00:
FN-7039 (U5/U6) DELETED the workflow-step CRUD REST surface: `GET/POST/PATCH/DELETE /api/workflow-steps`, `/api/workflow-steps/:id/refine`, `/api/workflow-step-templates/:id/create`, and the `migrateLegacyWorkflowSteps` route are gone (the `workflow_steps` table was dropped in migration 131). Only the plugin-template palette endpoints remain. Do not re-document the removed routes as live.
-->

The legacy workflow-step CRUD routes were removed — quality gates are graph nodes authored in the [Workflow Editor](./workflow-editor.md), not REST-managed records. Only the plugin-contributed palette endpoints remain:

| Endpoint | Purpose |
|---|---|
| `GET /api/workflow-step-templates` | List plugin-contributed step templates (the editor's optional-group palette); the built-in catalog was removed, so this serves plugin templates only |
| `GET /api/plugin-workflow-step-templates` | Same plugin templates with full palette metadata (plugin attribution) |

Per-task gate enablement is not a REST CRUD surface: it is the `enabledWorkflowSteps` array on the task (optional-group node ids), set at create time and via task update.

## Workflow Settings

Workflows can declare **typed settings** in their IR — the same authoring pattern as
custom task fields, one level up. A setting declaration carries `{ id, name, type,
default?, options?, description? }` with the type whitelist `string | text | number |
boolean | enum | multi-enum`. Declarations are validated at save (unique ids, type
whitelist, options only for enum kinds, default validates against its own type).

Setting **values** persist per `(workflowId, projectId)` in a dedicated value table,
separate from the declarations: built-in workflows declare settings but their
declarations are non-editable, while their *values* are writable per project. The
engine resolves *effective settings* per task as `stored value ?? declaration
default`, dropping any stored value that no longer validates against the current
declaration (drop-on-orphan) and falling back to the default.

The **step-execution**, **review/approval**, **per-phase model-lane**,
**triage/spec policy**, and **planner oversight** knobs are workflow settings
declared by `builtin:coding`. Large tasks remain one task with a complete plan;
triage does not fan them out. Planner oversight uses `plannerOversightLevel`
(default `autonomous`) with `off`, `observe`, `steer`, and `autonomous` values —
full steering/control is ON for every workflow unless explicitly changed. Tasks
may set a nullable `Task.plannerOversightLevel` override that wins over the
workflow value when present; `resolveEffectivePlannerOversightLevel` in
`@fusion/core` resolves the effective level as task override → workflow
effective value → `autonomous`. The overseer runtime/monitoring behavior that
acts on this level is still follow-up work (FN-7511+). See
[Settings Reference → Workflow Settings](./settings-reference.md#workflow-settings)
for the full moved-key catalog, the editor walkthrough, and the export/sync posture.

Authoring surfaces:

- **Workflow editor → Settings panel** — Definitions (declarations/defaults) and
  Values (per-project) tabs.
- **Agent tools** — `fn_workflow_create`/`fn_workflow_update` accept `settings`
  declarations; `fn_workflow_settings` reads/writes values.

## Screenshot

![Workflow quality-gate results](./screenshots/workflow-steps.png)

See also: [Task Management](./task-management.md) and [Settings Reference](./settings-reference.md).

## Best-effort Feature-Video Review Artifacts

When the project or task-level [`reviewArtifacts`](./settings-reference.md) policy permits a completed task, the executor attempts a short feature-video immediately before its clean handoff to review. It is an optional deliverable: browser discovery, navigation, recording, and artifact-registration failures are logged and never block completion or review handoff.

The MVP requires a persisted `review-artifact-scenario` task document containing JSON such as `{ "baseUrl": "http://127.0.0.1:5173", "targetRoute": "/settings" }`. The URL must be `http` or `https` on `127.0.0.1`, `localhost`, or `::1`; missing, malformed, remote, or unreachable scenarios are skipped. Fusion does not start or manage this server. An optional `flowScript` identifier is accepted for future registered flows; unknown identifiers use the default navigate-and-settle recording.

Capture uses local Chromium through `playwright-core` and records WebM. Recording is capped at 15 seconds (normally three seconds); output over the size cap is rejected without artifact registration rather than trimmed or re-encoded. A successful recording is registered through the normal artifact registry as `type="video"`, `mimeType="video/webm"`, and linked to its task, so existing review-artifact galleries display it. When review artifacts are enabled, executor-generated verification videos also appear in the top-level Quality hub.

## Direct-review kind for custom nodes

A top-level `prompt`, `gate`, `script`, or `optional-group` node may set `config.reviewKind` to exactly `"plan"` or `"code"`. This is an explicit metadata declaration for the direct Review tab; it does not change routing, gate mode, retries, merge blocking, or execution behavior. For example:

```json
{ "id": "architecture-review", "kind": "prompt", "config": { "name": "Architecture review", "reviewKind": "code", "prompt": "Review the proposed architecture." } }
```

When a marked supported node runs, its pending and terminal workflow-step result snapshots the declared value. Review-kind prompt and declared `reviewKind` script output may end with one JSON object containing `verdict`, `notes`, `findings`, and optional `supersededFindingIds`. Each finding has a stable `id`, actionable `title` and `body`, optional `filePath`, positive `line`, severity, and optional resolution: `resolved-in-review` is a self-fixed receipt and `superseded` is a re-verified stale finding. Absent resolution means open; explicit `open` and invalid resolutions are dropped while the finding remains. Fusion trims and bounds strings, drops malformed entries, and suffixes duplicate IDs; it never splits Markdown prose into findings.

Review prompts list earlier open finding IDs. A later reviewer may claim only those IDs in `supersededFindingIds`; the audit-only list is carried on `WorkflowStepResult` and applied to earlier persisted findings at the engine result sink. This works for prompt and declared review scripts, while unmarked scripts cannot emit review metadata. Supersession is always an explicit reviewer claim: Fusion never infers it from commit timestamps.

Findings persist through both ordinary-node and optional-group result writers in the existing JSONB result. A retry moves the replaced result (including its findings) into bounded single-level `priorAttempts`; only current findings are actionable. Findings do not alter verdict parsing, merge blocking, recovery, or retry routing. Open findings continue through the severity gate and advisory/remediation paths; resolved receipts are excluded from those actionable paths without rewriting an explicit `REVISE` verdict. A row without findings keeps its one prose/notes fallback item. Omission means the node is **not** a direct review, regardless of its ID, label, verdict, output prose, phase, or gate mode. Markers are rejected on foreach and loop templates and optional-group source/template nodes: those executions do not yet have an instance-safe current-result or Review-tab address contract.

## Durable workflow principals

Only session-launching nodes acquire a workflow principal: planning prompts use `triage`; implementation, remediation, script/CLI-agent and completion prompts use `executor`; `step-review` and review prompts use `reviewer`; merge prompts use `merger`. Control and lifecycle nodes, including start/end, hold, split/join, containers, parse-steps, notifications, asks, gates, and `review-handoff`, have no principal.

A review node may persist `reviewerAgentId` in its IR. It is exact-node scoped and may name any permanent agent. Resolution is reviewer override (review only), column binding, then a matching role pool. Execute nodes additionally prefer the durable task owner when it remains an eligible executor. Claimed `workflow_work_items` persist principal, role, authority kind, and node-instance fence. Named unavailable principals hold closed; pool exhaustion is reported separately.

## Intake executor ownership

Task creation resolves ownership once at the shared pre-insert boundary used by ordinary and reserved-ID creates. A durable owner must be a non-ephemeral, runtime-enabled executor not paused or errored and permitted by implementation assignment policy. A valid explicit owner wins; otherwise the first reachable execute-node column binding is used, then the deterministic executor pool. Planning and review principals remain work-item-scoped and never rewrite this owner.

`workflowId: null` disables workflow-step materialization only: it still resolves from the executor pool. The only internal exemption is an options-bag reason for terminal, historical, or fixture creation; no HTTP/tool/CLI payload can set it. Resolution outcomes are distinct: `selected` persists an owner; internal `exempt` deliberately persists null; `rejected` fails before insertion; and `unowned` succeeds only when no eligible executor exists, emitting `task:intake-owner-unresolved` for ordinary later assignment.

### Board visibility of pre-release Plan Review

Board hold-lane payloads can expose a transient `releaseGate` verdict. It makes the resolved pre-release Plan Review node, its column/default-on state, and a capacity-boundary continuation observable to Promote controls without duplicating workflow-gate rules in the browser.

## Foreach merge admission

A workflow whose `foreach` template contains `step-execute` may use terminal live task-step coverage as merge implementation proof when it expects at least one instance. Every expected instance must map to a `done` or `skipped` live step. This supports Review Level 0, which intentionally disables optional node-result groups. Zero expected instances still require a relevant `source:"node"` pre-merge result, and pending or failed node results remain blocking.

When the merge boundary cannot be proven, Fusion emits the terminal graph value `merge-boundary-unproven` and parks the task as failed with an actionable error. It does not silently retain the task in the review lane or repeat the same boundary check through bounded auto-merge retry.

### Workspace Code Review remediation

Workspace Code Review carries repository-specific outcomes. Structured findings are repository-qualified (including their identifiers and file paths), retained on the aggregate review result, and persisted on the workflow step result so named-remediation workflows can turn a REVISE into explicit fix work. Remediation gate identity is structural: `reviewKind: "code"` identifies Code Review even when a custom workflow uses a different node id, and `workflowAction: "deterministic-verification"` identifies Verification. A blocking finding inside a confirmed `repositoryScope.repositories` entry is remediable even when its file is not yet in PROMPT.md File Scope; accepting the finding appends a named fix step and widens File Scope atomically. A failed review is remediated from the failing repository's acquired worktree without persisting a singular workspace-root worktree. The convergence ladder's stage-two arbiter reads that same failing repository checkout and uses it for an upheld-review bounce. Repeated unchanged or exhausted automatic review input is recorded and released as non-blocking rather than creating an engine-authored human hold; landing still requires current approval evidence for every modified scoped repository. Scope changes clear both approval evidence and the remediation target atomically, while a current-scope APPROVE clears its matching target before graph completion. Every refusal to schedule remediation is recorded on the card with the failed step, concrete cause, and available retry or privileged-bypass remedy.

### Workspace Code Review seal

For workspace tasks, Code Review is the final write-sensitive stage before landing. Completion and other write-capable finalization stages run before it. A missing or stale workspace approval returns the task to Code Review (`workspace-review-required`) so a new current-scope approval is produced before merge.

## Review convergence

Automatic remediation retains a failed review as a non-blocking `skipped` carrier. The carrier stores the failed verdict, findings, and bounded prior-attempt ledger, but never bypass metadata, so it cannot satisfy a review gate by itself. This applies to remediation bounces, graph-failure resumes, and remediation-owned replans; explicit operator retry remains a clean slate.

Each review result records the commit that the reviewer inspected. On the next same-gate Code Review, Fusion compares that anchor with the current commit and presents an explicit changed-since summary with the commit count, bounded changed-file list, and diff stat. If no commits landed, the prompt states that the tree is frozen and directs the reviewer to maintain prior findings by ID or approve. Legacy results without an anchor, unavailable Git evidence, and workspace multi-repository reviews omit this singular-worktree summary rather than inventing progress.

The next reviewer also receives the same-gate attempt history and open findings. An implementer may call `fn_review_dispute(findingId, rationale)`: this records a contested-but-open annotation, so the finding remains blocking and visible. The reviewer must supersede it or rebut it with `rebutsDisputedFindingId`; only a terminal same-gate verdict that does neither marks it `dispute-upheld`.

Repeated unchanged review input routes through the shared convergence ladder. Its model notch checks the dedicated review-convergence target first and the configured execution fallback lane second, taking the first complete model pair that differs from the task's effective execution model. A configured but identical dedicated target is discarded instead of blocking a distinct fallback. If neither candidate is distinct, Fusion advances directly to arbitration without dispatching another identical remediation round. Budget exhaustion and the Plan Review cap retain their existing stage-one lifecycle actions because they do not prove a frozen tree. Arbitration may release only its exact fenced failed gate; it cannot release sibling gates, and a split with binding findings remains blocking.

These stage-one escalations park the card in place at `status: "awaiting-approval"` (`awaitingApprovalReason: "code-review-non-convergence"` for the Code Review ladder, `"plan-review-replan-cap"` for the Plan Review cap), so their exits are not merge-only. A human move of the held card out of a review lane destroys the step-result evidence the hold anchors to, so the move clears the hold atomically (`task:move-cleared-approval-hold`) — for a `plan-review-replan-cap` card this **deliberately restarts the plan-review revision budget**: the operator's move is the intent signal that the capped loop deserves a fresh run, the re-entered review repopulates the counted rows, and the shared absolute revision backstop still bounds the total. A card whose hold drifted on a pre-fix build (hold present, evidence already gone before any move) is repaired in place by the self-healing sweep `reconcile-orphaned-non-convergence-holds`, which admits **both** parked reason codes — `code-review-non-convergence` and `plan-review-replan-cap` — under the same evidence test, so neither class is Code-Review-only in its recovery (RUFU-314). The repair is a clear in the card's current column: no lifecycle move, and an in-place clear rather than a merge in every lane — see `docs/architecture.md` § Approval-hold / gate-evidence pair invariant.

A provably empty singular Code Review diff is a definite review input. When `noCommitsExpected: true` is already durable, Fusion records a `passed` Code Review result without dispatching a model; the downstream no-op finalizer requires that passed gate and still applies all of its evidence guards. Otherwise an empty-diff `REVISE` is offered to the remediation producer FIRST: a Code Review or Verification gate that can name fix work returns the card to WIP with that work, because a card must never be parked merely for missing fix steps. Only when no producer serves the gate, or when the producer genuinely declines, does the empty-diff close run — and for those gates it keeps its original position ahead of every revision-budget refusal, including zero and invalid budgets. The close still compare-and-sets the exact failed attempt, so a concurrent approval, operator bypass, supersession, remediation archive, pause, delete, or hold wins the race.

## Review-gated coding

`builtin:review-gated-coding` is an opt-in coding workflow. Its task steps contain implementation work only. Verification, Code Review, and Documentation & Delivery run in that order as review-column gates. A failed Verification appends `Fix: Fix failing <label>` remediation steps, while a failed Code Review appends `Fix: <finding title>` remediation steps to the end of the task list. Their durable `remediation` provenance records the gate, finding, affected file, and wave; for Code Review, `remediation.detail` retains the finding body. Step names are never used to classify remediation. Every name comes from `formatRemediationStepName`, which strips any inherited `Fix:` or `Fix #n of X:` marker before re-prefixing and bounds the headline to 160 characters, so a second wave on one card carries one marker instead of inheriting the first wave's name (RUFU-865); `remediation.detail` keeps the full unbounded text because dedupe reads it, never the name.

Review-to-fix remediation waves continue while actionable evidence changes and the resolved revision budget has room. Missing actionable findings, out-of-scope findings, duplicate-only open remediation, unchanged Code Review input, and unchanged normalized Verification measurements are recorded on the card and released as non-blocking rather than returning the task to implementation without work or creating an engine-authored human hold. Standard Code Review is bounded to three rounds unless workflow values or authored node policy override it. `parse-steps` uses `preserveRemediationSteps` to stop before replacement writes when live remediation exists, while `implementationOnlySteps` only audits gate-like plan steps and never deletes them.

### Merge-boundary evidence recovery (FN-9345)

Merge admission is fail-closed: Fusion never invokes a merge requester when required implementation evidence is missing. If an unfinished durable checklist reaches a resolved review lane without its implementation proof, the graph records an operator-visible evidence-recovery message and returns the card to the workflow's resolved implementation lane with progress and its worktree preserved. This named remediation is limited to the typed boundary condition; paused, deleted, terminal, externally blocked, and settled cards are not moved. A later merge attempt must re-evaluate durable proof—Fusion never creates checklist completion, node results, approvals, or no-commit outcomes to satisfy the boundary.

#### Receipt-backed stale callback waiver (FN-9429)

For an effective automatic singular-repository task, a required pre-merge node explicitly declared `reviewKind: "code"` may be waived when its callback is proven stale for at least 15 minutes. Fusion requires no active session, execution lock, or runtime owner, no fresh review lease, no pause or WIP ownership, no manual PR, and no unresolved finding. The terminal `skipped` carrier is not reviewer approval and records no approving verdict.

The carrier opens a gate only with its exact project-scoped TaskStore-issued receipt, bound to the task, step, prior attempt, fixed system actor/reason, policy version, and issuance time. Activity, audit rows, and copied result JSON are diagnostic only and cannot authorize a waiver. Plan, unclassified/non-review, workspace, non-required, held, and content-unprovable cases remain blocked; operators continue to use the audited review-lane bypass for excluded cases.

**The waiver speaks only to a verdict that was produced and then lost (RUFU-475).** Two failure classes are not interchangeable: an attempt whose review ran and whose verdict was lost in delivery is the class the waiver was invented for, while an attempt that never dispatched a reviewer because the review input could not be captured read zero lines of the changed content and holds no lost callback to forgive. The cause is the REUSED RUFU-857 `reviewInputProofReason` field on `WorkflowStepResult` (not a new field): it is written only at pre-dispatch refusal time, so one shared presence-based predicate, `hasReviewInputCaptureFailure` in `packages/core/src/workflows/workflow-step-results.ts`, reads it on the row itself or on any preserved `priorAttempts` entry, and three authorities consult it - the engine issuance sweep does not select the candidate, the store's advisory-locked issuance choke point refuses with the named reason `review-input-capture-failure` (no receipt, no carrier rewrite, no audit row), and the merge authority's receipt validator, `hasValidStaleReviewCallbackWaiver`, returns false for a carrier whose row or preserved prior names the capture class, so a receipt already attached to such a carrier is inert at the gate. A capture-failure card keeps its blocking `failed` record and stays a permanent review candidate; the operator's audited bypass (`fn_task_bypass_review`, surfaced as `bypassedBy`) remains the single release route. The cause deliberately does not enter the attempt identity, so receipts already issued for the lost-verdict class are never stranded.

#### Current-head PR readiness (FN-9439)

PR lifecycle nodes and merge admission use the persisted provider-neutral readiness snapshot for the PR entity's exact head SHA. A push invalidates prior approval, checks, deployment, and mergeability evidence; a delayed response for the older SHA is rejected by the store fence. Nodes fail closed when the snapshot is stale, terminal, incomplete, unsupported, permission-denied, or transiently unavailable. Provider adapters must report those capability outcomes explicitly rather than returning null or pending values.

When a fresh authoritative observation reports that exact current head as merged and includes merge-commit proof, reconciliation runs before generic retry release. Fusion records the landing and enters only the workflow graph's success-reachable post-merge closeout node; it does not replay planning, implementation, pre-merge checks, branch updates, or auto-merge. If no closeout node is declared, the existing proof-gated finalizer moves the task to its resolved complete lane. A closed, stale, foreign, mismatched, or capability-unavailable observation does not change task ownership or lifecycle state. Documentation and other follow-up work should be tracked independently, so it never blocks completion of the already landed parent task.
