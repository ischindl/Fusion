---
"@runfusion/fusion": patch
---

summary: Long-term memory appends now refuse past a hard write ceiling and land the note in the dated layer.
category: fix
dev: New code-owned MEMORY_LONG_TERM_WRITE_CEILING_BYTES (49,152 B, 1.5x the 32,768 B budget) in packages/engine/src/memory/memory-budget.ts, enforced in fn_memory_append for both the agent and project scopes; a refused note is re-filed verbatim into the previous UTC calendar day's dated daily file (never the run-day file, which the dreams pass replaces), so the budgeted MEMORY.md stays byte-identical and the text stays searchable. A single long-term entry larger than the 24,576 B convergence target is refused too, because the roll-up cannot retire it without emptying the file. runLongTermMemoryMaintenance now returns nonConvergentFindings - the files where collapseCanConverge and retirementCanConverge are both false - and the self-healing sweep emits one Mailbox notice per stuck file per window through options.messageStore. No new run-audit metadata key, no settings knob.
