---
"@runfusion/fusion": patch
---

summary: Bound maintenance overruns with durable audit rows, cap the orphan-branch pass, and bound startup steps.
category: fix
dev: New maintenance:step-deadline-exceeded / maintenance:batch-budget-exceeded run-audit events (prose-documented in docs/run-audit.md, outside the curated catalogue); cleanupOrphanedBranches gets a per-pass inspection and wall budget with a rotating cursor that defers instead of dropping; startup recovery steps run under the same wall bound as maintenance steps.
