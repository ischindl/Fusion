---
"@runfusion/fusion": patch
---

summary: Post-merge gate exemptions on landed cards are now auditable instead of silent.
category: internal
dev: New run-audit event task:post-merge-gate-exempted emitted by the auto-merge finalization exemption block (RUFU-1391). Metadata is ids/enums/booleans only (gate, notApplicableReason, surface, mergeConfirmed, outcome), bounded per (card, gate, reason, surface) episode per 6h window of the card's landing age, with a paired withheld row (reason ir-unresolvable) when the card's own workflow IR cannot be resolved. Outside the curated delivery-pipeline catalogue; documented as prose in docs/run-audit.md.