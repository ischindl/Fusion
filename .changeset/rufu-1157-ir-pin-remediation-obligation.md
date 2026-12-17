---
"@runfusion/fusion": patch
---

summary: Fix resume placement skipping a card's own remediation node; report the obligation with its owning seam.
category: fix
dev: `resolveResumePlacement` reads `outstandingRemediationObligation` at the single placement authority and places at the remediation node (`source: "ir-pin"`) only where entry is legal; behind-lane cases keep the lane answer and record `obligation-reported`/`obligation-honored` on `task:resume-placement-mismatch` naming `code-review-revise-remediation` as the owner. See docs/run-audit.md → Resume-placement coherence diagnostics.