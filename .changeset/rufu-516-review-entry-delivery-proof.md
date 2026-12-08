---
"@runfusion/fusion": patch
---

summary: Review lane refuses a zero-commit, no-claim card at its entry doors; a stray REVISE gets remediation or an owner.
category: fix
dev: Adds `task:column-entry-refused-review-role` (bounded-seam, ids-only, three-door `gate` discriminator), the pure delivery-proof verdict + refusal-text factory, the graph node-entry boundary guard, the handoff-to-review guard, and the graph-failure outside-review producer arm. Prose-documented in docs/run-audit.md and docs/architecture.md (deliberately outside the curated catalogue).