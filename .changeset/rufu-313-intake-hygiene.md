---
"@runfusion/fusion": minor
---

summary: Add opt-in intake hygiene: a per-creator open-card budget and an audited intake TTL retiring aged never-executed cards.
category: feature
dev: New project settings `autonomousIntakeOpenCardBudget` (unset = off; surplus creates fold onto an open card with a History line, bounded `sourceMetadata.intakeEvidence` entries, and `task:intake-budget-folded` run-audit rows) and `intakeTtlDays` (default 30, 0 disables; the `reconcile-stale-intake-cards` self-healing sweep soft-deletes aged never-executed intake cards with `task:intake-ttl-retired` rows and one mailbox notice per card). Both events are documented as prose in docs/run-audit.md.