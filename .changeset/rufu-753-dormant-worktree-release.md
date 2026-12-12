---
"@runfusion/fusion": minor
---

summary: Automatically release dormant retained worktrees so they stop consuming maxWorktrees slots.
category: feature
dev: New self-healing sweep `reconcile-dormant-retained-worktrees` (maintenance batch 2 + startup recovery) proves a retained checkout disposable (content the removal door can discard, branch ref resolving), removes the directory, clears only the recorded path fields, and preserves branch/base for re-acquisition. Ignored-only trees are admitted through a dedicated durability proof channel (`RemovalReason.DormantRetainedRelease`, `durableIgnoredProof`, closed set `DURABLE_IGNORED_PROOF_REASONS`) - the regenerable allowlist and the post-landing proof set are unchanged. Audit events `task:reconcile-dormant-retained-worktrees` / `-no-action`. Off-switch: project setting `dormantRetainedWorktreeReleaseEnabled` (default true). `computeConcurrencyGateDiagnostic` is now exported for the symptom-verification suite.