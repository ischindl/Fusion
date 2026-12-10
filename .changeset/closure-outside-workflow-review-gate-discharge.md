---
"@runfusion/fusion": patch
---

summary: Closure of delivered cards no longer refuses dead review-lane parks, dead-lane steps, or slave-node worktrees.
category: fix
dev: A card carrying a durable outside-workflow closure record now discharges four named merge-door walls in `getTaskMergeBlocker` — the engine's `REVIEW_GATE_REMEDIATION_UNSCHEDULED:` park (matched on the producer's exported literal from `tasks/review-gate-park.ts`), non-terminal `steps`, and ownerless verdict-less `skipped` gate rows (`owedVerdictSkip`) — while every other blocking status, authored verdict, and unrecorded card keeps refusing. An absent recorded worktree leg is proven from the branch ref the shared repository carries (ancestry containment, else bounded 200-commit patch-equivalence via `git cherry`, measured from the main checkout against the same `resolveIntegrationBase` the present legs use) and reads `already-landed`; every unprovable shape keeps the `leg-absent` refusal. Workspace-member legs are excluded from the branch-ref proof by design.
