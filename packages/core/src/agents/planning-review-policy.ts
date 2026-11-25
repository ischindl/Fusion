/*
 * FNXC:PlanningReviewCompleteness 2026-08-04-06:35:
 * Planning and Plan Review share one completeness contract: planning researches
 * and maps the full requirement ledger up front, while review evaluates the whole
 * artifact and batches every independently discoverable blocker in one round.
 *
 * FNXC:ReviewSeverityGate 2026-08-10-17:33:
 * Two clauses were removed from the review procedure because they manufactured revision rounds rather
 * than finding defects. The former step 6 ordered a full re-derivation of the artifact after every edit
 * ("distrust the edit ... rebuild the ledger ... fresh holistic pass"), which surfaced a new crop of
 * previously-acceptable observations each round; the former step 3's "keep wording polish advisory"
 * carve-out was too weak to stop them being filed as blockers. Re-review is now incremental (see
 * REVIEW_REREVIEW_POLICY) and nits are suppressed at the source (see REVIEW_SEVERITY_POLICY).
 * Measured driver: 311 of 331 findings over 14 days were spec-internal-consistency complaints, and
 * tasks with >=5 remediation rounds consumed 78% of all task active time.
 *
 * FNXC:PlanPremiseAuthoring 2026-11-18-06:25 (RUFU-727):
 * All three surfaces below gained one authoring rule: an absence premise (\`file-absent\` or a \`text-absent\`
 * literal) may not name a path inside the plan's own File Scope. Such a premise is self-consuming — running
 * the plan is exactly what would falsify it — and it is resolvable from the two sections alone, so it belongs
 * at authoring time. Before the rule, cards shipped them and the cost surfaced at the release door after a
 * pickaxe falsifier scan per premise: the \`premise-invalidated-by-delivery\` verdict refuses release while the
 * card's own delivery is attached, and re-planning cannot help, because no plan can make an absence survive
 * the delivery that removes it. Plan Review now refuses the shape deterministically (see
 * \`packages/engine/src/spec-validation/plan-premise-shape.ts\`); the wording here exists so the shape is never
 * written, which is the only outcome that costs no revision round at all.
 */
// RUFU-894: imported from the pure leaf, NOT from `plan-premises.js` — this module is inside the
// dashboard's browser bundle (types.ts -> task-follow-up -> builtin-plan-review-group -> here) and the
// parser module imports `node:path`. `core-types-browser-leaf.test.ts` is the guard.
import { PLAN_PREMISES_BULLETS_ONLY_RULE } from "../planner/plan-premises-rule.js";

/*
FNXC:PlanningBoundaryHonesty 2026-11-24-23:45 (RUFU-792):
The sanctioned line below is the ONLY honest way a specification may hand off a verification step that its
own lane could not measure. It exists because there was no such marker: RUFU-790 delivered a 313-line spec
whose Step 6 verification was never run and never admitted as unrun, so Plan Review could not tell a lane
limit from planner carelessness — the exact distinction review exists to make. The shape is modelled on the
existing `upstream-pending-verification` marker in AGENTS.md, which covers external-integration evidence
only and deliberately says nothing about a test baseline.

It is declared HERE rather than in `packages/engine/src/execution/prompt-layers.ts` (which the intake File
Scope proposed) because that module's rule is that the serialized system prompt carries config-time inputs
only and is byte-stable per role (RUFU-267, guarded by `scripts/check-prompt-volatility.mjs`). This text is
per-role stable, but it must also survive a user workflow that overrides the default planner prompt, so it
reaches the planner through the policy constants below and through the specification REQUEST, neither of
which is a serialized system prompt. Placement in this module is deliberate: planning and Plan Review read
the same string, so the promise and the adjudication of the promise cannot drift apart.
*/
export const UNVERIFIED_VERIFICATION_BASELINE_MARKER = "Verification baseline: unverified (planning lane, read-only boundary)";

/*
FNXC:PlanningBoundaryHonesty 2026-11-24-23:45 (RUFU-792):
One declaration of what the checkout-free planning lane's read-only boundary withholds, what it still
permits, and what a spec must therefore say. Both consumers read it: `wrapToolsWithBoundary` in
`packages/engine/src/pi.ts` composes its refusal sentences from these names, and
`formatPlanningWorkspaceBoundarySection()` puts the same facts in front of the planner before it guesses.

`usableTools` MUST stay identical to the module-private `readOnlyTools` set in `pi.ts` (read, glob, grep,
find, ls). That set is not exported, so the agreement cannot be import-checked; it is proven behaviorally
by `packages/engine/src/__tests__/planning-session-boundary-writes.test.ts`, which calls every tool named
here through the wrapped set and requires each to return `ok: true`. Add a tool to one side without the
other and that suite goes red, which is the only enforcement available.
*/
export const PLANNING_READ_ONLY_BOUNDARY_CONTRACT = {
  refusedTools: ["bash", "fn_run_verification"],
  usableTools: ["read", "grep", "find", "ls", "glob"],
  publicationSurfaces: ["fn_task_prompt_write", "fn_task_document_write"],
  consequence: `No test, build, lint, or typecheck baseline can be measured in this lane, so a specification that promises verification declares \`${UNVERIFIED_VERIFICATION_BASELINE_MARKER}\` instead of claiming a measured result.`,
} as const;

/** `"a, b and c"` — one place so a refusal and a prompt section never phrase the same list differently. */
function enumerateNames(names: readonly string[]): string {
  if (names.length === 0) return "";
  if (names.length === 1) return names[0];
  return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

/**
 * The planning-lane declaration of its own workspace boundary, in the request the planner reads.
 *
 * Takes no inputs on purpose: it is a constant projection of {@link PLANNING_READ_ONLY_BOUNDARY_CONTRACT},
 * so it is directly testable in `@fusion/core` and cannot become per-request prompt-volatile state. It is
 * interpolated into the specification request built by `buildSpecificationPrompt`, ahead of the project
 * commands, so the boundary is declared before the model is handed the commands it cannot run. Its text may
 * not contain the two-word phrase that `packages/engine/src/__tests__/triage-planning-prompt-single-source.test.ts`
 * forbids across the whole planning request, so write "once per request" wherever that idea is needed.
 */
export function formatPlanningWorkspaceBoundarySection(): string {
  const { refusedTools, usableTools, publicationSurfaces, consequence } = PLANNING_READ_ONLY_BOUNDARY_CONTRACT;
  return [
    "## Planning Workspace Boundary",
    "",
    `This planning lane runs under a deliberate read-only workspace boundary: \`${enumerateNames(refusedTools)}\` are refused, so this lane cannot run its own checks. Read the repository with \`${enumerateNames(usableTools)}\` and publish with \`${enumerateNames(publicationSurfaces)}\`.`,
    "",
    consequence,
    "",
    UNVERIFIED_VERIFICATION_BASELINE_MARKER,
    "",
    "Still name every concrete command the executor must run and the observable result each one produces. Do not write that a command passed when this lane did not run it.",
  ].join("\n");
}

/*
FNXC:PlanPremiseAuthoring 2026-11-25-15:20 (RUFU-894):
The bullets-only rule for the `## Plan Premises` body now rides ONE exported string, `PLAN_PREMISES_BULLETS_ONLY_RULE`,
interpolated into every surface that teaches the section's shape: the planning procedure's item 6, the Plan Review
criterion's item 3, the PROMPT.md template block in `agents/agent-prompts.ts`, and both refusal channels
(`formatPlanPremiseGrammarDiagnostic` and the `invalid-plan-premises` write guidance). RUFU-651's finding was that
three hand-maintained copies of a rule drifted; a constant read by all five cannot.

`FAST_PLANNING_COMPLETENESS_POLICY` deliberately carries none of it. Its resolved prompt measures 7 494 characters
against the 7 500 cap in `agent-prompts.test.ts` - five characters of room - so even a two-word clause overflows it,
and the cap is the guard against fast planning growing back into full planning rather than a budget to raise for
this rule. The fast lane is protected by the two seams instead: the publication gate refuses an authored section it
cannot parse (RUFU-894) and the refusal it receives quotes this same string, so the fast planner learns the rule at
the moment it can act on it. Same shape as the `## Dependencies` exclusion documented above (RUFU-750).
*/
export const PLANNING_COMPLETENESS_POLICY = `## Mandatory Planning Completeness Procedure

Before writing the final PROMPT.md:

1. Build an internal **planning ledger** from the Original Description, user comments, project instructions, cited issue/report, and any saved planning document. Preserve every requirement, settled decision, explicit non-goal, and acceptance outcome; do not silently replace the reporter's contract with a narrower reproduction.
2. Research before structuring the plan. Trace the affected behavior through its real production entry points, callers, writers/readers, shared consumers, persistence boundaries, recovery paths, and existing tests. Resolve planning-time facts from the repository now; defer only details that genuinely require implementation-time discovery, and label those explicitly.
3. For stateful, lifecycle, persistence, or concurrency work, enumerate the participant graph and both relevant orderings: stale-work cancellation/fencing, lock order and reentrancy, transaction boundaries, pool/transport limits, competing recovery paths, configuration/deployment identities, bypass/force paths, and failure cleanup. Every stated invariant must name the surfaces that preserve it.
4. Map every ledger row to concrete File Scope entries, dependency-ordered implementation steps, and verification. Each feature-bearing step must name specific automated test scenarios with the input/state, action or ordering, and expected observable result; helper-only tests do not prove production reachability.
5. Keep scope disciplined. Reuse current architecture and documented patterns unless the reporter contract requires a redesign. Put optional cleanup and adjacent ideas outside the active steps.
6. Add a mandatory \`## Plan Premises\` section containing one to a few atomic, refutable facts that the implementation depends on. Each bullet must be exactly one JSON object using only \`file-exists\`, \`file-absent\`, \`text-present\`, or \`text-absent\`; use a project-relative path and a non-empty literal for text facts. ${PLAN_PREMISES_BULLETS_ONLY_RULE} - a note written inside the section is a card that can never start, because the board reads that section as machine facts and refuses it rather than guessing. Do not write goals, prose, shell commands, globs, regular expressions, or tautologies as premises. Never premise an absence (\`file-absent\`, or a \`text-absent\` literal) on a path this plan's own File Scope declares it will write: running the plan is what would falsify that premise, so it can never be verified against the delivered commit. Either premise on a path the plan does not touch, or state the intended end state as a tested Completion Criterion instead. The sibling failure to avoid is quoting a \`text-present\` literal out of source this plan's own Steps rewrite: such a premise is true only on the pre-work tree, so a card that finishes its work into a rewritten file reads as a stale plan. Quote a fact that must STAY true after the edit, or move it into the Completion Criteria.
7. Before persisting PROMPT.md, perform a fresh holistic completeness pass across the whole ledger. Try to disprove the plan by checking referenced paths and patterns, missing consumers, contradictory steps, uncovered failure orderings, and acceptance criteria without tests. Fix all gaps in one pass.
8. Treat the planning lane's read-only workspace boundary as deliberate, not as an obstacle to route around: \`bash\` and \`fn_run_verification\` are refused here, so a verification baseline cannot be measured in this lane. Establish repository facts with \`read\`, \`grep\`, \`find\`, \`ls\`, and \`glob\`. In every step that promises verification and in the Completion Criteria, carry the literal line \`${UNVERIFIED_VERIFICATION_BASELINE_MARKER}\` while still naming each concrete command and the observable result it must produce. Do not claim anything passed that this lane did not run; an unverified baseline is honest documentation here, and Plan Review REVISEs it only when the spec asserts measured results it cannot substantiate.

On a revision, treat the cumulative revision ledger as durable decisions unless a later entry explicitly supersedes one: preserve resolved items, address every unresolved item surgically, and rerun the complete procedure instead of checking only the latest comment.`;

/*
FNXC:PlanPremiseAuthoring 2026-11-18-06:36 (RUFU-727):
`FAST_PLANNING_COMPLETENESS_POLICY` carries the rule in ONE clause — "facts that stay true after your edits — never premise an absence on a path you write" — because the fast prompt sits within a few characters of its own absolute budget (`agent-prompts.test.ts` caps it below 7 500 chars and at a third of the standard prompt), and that budget is a guard against fast planning growing back into full planning, not a budget to be raised for this rule. The clause is therefore byte-budget-neutral: it replaced the sentence that restated the four kinds and the relative-path/non-empty-literal shape, which the PROMPT.md template's own `## Plan Premises` bullet already states verbatim in every lane. The fragile-`text-present` warning below is deliberately NOT mirrored into the fast copy for the same reason; the deterministic gate and the reviewer carry that judgment.
*/
export const FAST_PLANNING_COMPLETENESS_POLICY = `## Fast Planning Completeness Check

Before writing PROMPT.md, build a compact internal ledger from the Original Description, user comments, project rules, and acceptance outcomes. Inspect the real production callers/consumers, persistence or recovery paths, and nearby tests before choosing File Scope. For stateful or concurrent work, enumerate every participant plus both relevant orderings and failure cleanup. Map each requirement to a concrete step, file, and automated test scenario. Add \`## Plan Premises\`: 1–3 JSON facts that stay true after your edits — never premise an absence on a path you write. Then reread the whole plan once for missing surfaces, contradictions, and unproved outcomes. On revision, preserve prior decisions and address the complete cumulative ledger, not only the latest note.`;

export const PLAN_REVIEW_COMPLETENESS_POLICY = `## Mandatory Plan Review Procedure

Apply this procedure to plan/spec reviews only. Code reviews use their dedicated procedure.

Before choosing a verdict:

1. Build one **review ledger** for the entire PROMPT.md: Original Description and user comments; Mission and Completion Criteria; Surface Enumeration and Symptom Verification when required; every implementation step, File Scope entry, dependency, risk, and test/verification promise.
2. Complete the full review before reporting. Check coherence and requirement traceability, feasibility against the current repository, scope discipline, execution ordering, and verification quality. When relevant, also inspect security/data integrity, state transitions, concurrency orderings, deployment/configuration boundaries, recovery competitors, and force/bypass paths.
3. Validate \`## Plan Premises\`. REVISE when it is absent, empty, malformed, non-atomic, not deterministically verifiable, or expressed as prose/commands/globs/regex. Every bullet must be exactly one JSON object using only \`file-exists\`, \`file-absent\`, \`text-present\`, or \`text-absent\`, with a project-relative path and a non-empty literal for text facts; ${PLAN_PREMISES_BULLETS_ONLY_RULE}, and a section that carries anything else is a blocking finding rather than a nit - the release door refuses that shape on every pass, so an approved spec would still never start. The facts must be real implementation assumptions rather than goals or duplicated steps. REVISE also when a \`file-absent\` or \`text-absent\` bullet names a path inside the plan's own File Scope: the plan's execution is what would falsify that premise, so it is not a fact the implementation can be checked against afterwards — the correction is a premise on a path the plan does not touch, or a Completion Criterion asserting the delivered end state. REVISE the fragile presence shape too, which no deterministic gate can catch: a \`text-present\` literal quoted verbatim from source the plan's own Steps rewrite is true only before the work runs, so the card finishes its work into a stale-plan refusal. Judge it from the Steps and File Scope together, and direct the author to a fact that stays true after the edit or to a Completion Criterion.
4. Review at specification altitude. Block when a required behavior, surface, ordering, safety constraint, or proof is missing or the stated approach cannot work. A plan does not need to be internally seamless to be executable — judge whether a competent implementer would build the right thing from it, not whether every section agrees with every other section.
5. If REVISE is necessary, batch **all independently discoverable blocking findings** into this one verdict; do not stop after the first defect. Give each blocker a stable ID, cite the affected section or repository evidence, and state the concrete PROMPT.md correction.
6. After a same-session PROMPT.md edit, verify that the edit resolved what you asked for. Confine that check to the changed sections and their direct dependencies; a fresh whole-artifact re-derivation at this point produces new observations rather than new information.
7. Read the line \`${UNVERIFIED_VERIFICATION_BASELINE_MARKER}\` as honest documentation of a lane limit, not as an automatic REVISE: the planning lane is read-only in its checkout-free shape, so a planner there genuinely cannot measure what it names. Do not REVISE merely because a baseline is unverified. REVISE when the spec asserts measured results it cannot substantiate, when it promises verification while omitting that marker, or when it leaves the executor without concrete commands and expected results. Where your own lane can run the check, measure it instead of asking the planner to.

APPROVE when the plan is executable and verifiable, not when it is cosmetically perfect. If returning REVISE, the verdict notes must contain the complete blocking checklist because those notes are the durable input to the next planning round.`;
