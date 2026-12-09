---
"@runfusion/fusion": patch
---

summary: Withhold PROMPT.md injections whose composed document would duplicate a lockable section.
category: fix
dev: injectReviewAdvisoryNotes and injectWorkflowStepFailureInstructions (workflow-step-failure-injection) now validate the composed document through inspectPromptDocument and skip the write when the composition introduces a blocking integrity issue, leaving the durable document byte-identical. Previously a reviewer finding body carrying its own H2 heading (for example "## Steps") rendered verbatim into the injected section and spliced a second copy of the lockable section outside the resolved region. An already-duplicated source document is left unrepaired by these writers by design; duplication repair stays with the hygiene writer. Registered under the RUFU-948 bypass-writer classification (packages/engine/src/__tests__/prompt-bypass-writer-splice-guard.test.ts).