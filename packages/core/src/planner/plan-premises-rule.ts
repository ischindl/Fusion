/**
 * The one sentence that states what the body of a `## Plan Premises` section admits.
 *
 * FNXC:PlanPremiseAuthoring 2026-11-25-18:52 (RUFU-894):
 * Every surface that teaches the section's shape interpolates this constant — the planning procedure's
 * item 6, the Plan Review criterion's item 3, the PROMPT.md template block in `agents/agent-prompts.ts`,
 * and both refusal channels (`formatPlanPremiseGrammarDiagnostic` and the `invalid-plan-premises` write
 * guidance) — and the write-time integrity issue that refuses a prose line quotes the same string, so the
 * instruction an author reads and the verdict that refuses it cannot drift apart. RUFU-651's finding was
 * that hand-maintained copies of a rule drift; one constant read by all five cannot.
 *
 * FNXC:CoreBrowserLeaf 2026-11-25-18:52 (RUFU-894):
 * This rule lives in its own module, and NOT in `planner/plan-premises.ts` beside the parser that enforces
 * it, because the prompt modules that quote it are inside the dashboard's browser bundle. The policy
 * prompt is reachable through `types.ts -> tasks/task-follow-up.ts -> workflows/builtin-plan-review-group.ts
 * -> agents/planning-review-policy.ts`, and `plan-premises.ts` imports `node:path` for its path validation,
 * so importing the constant from the parser pulled a Node builtin into the browser graph and
 * `core-types-browser-leaf.test.ts` refused it — the same shape as RUFU-615, where the `[timing]` rule had
 * to leave `task-store/serialization.ts` for the pure `tasks/log-timing.ts` leaf. A leaf that carries the
 * rule may therefore import nothing at all; the parser re-exports this name so its public location never
 * moved, and the two cannot disagree because there is only one definition.
 */
export const PLAN_PREMISES_BULLETS_ONLY_RULE = "the section body holds nothing but `- {\"kind\":...}` bullets - no sentence, no note, no HTML comment; prose about the premises belongs in the paragraph BEFORE the heading";
