---
"@runfusion/fusion": patch
---

summary: Each 10-second engine poll now fetches only required fields, dropping comment and description payloads for every card.
category: performance
dev: `getFreshClaimSnapshot` keeps `workflowStepResults` and scalar identity/lease fields; other wide-read callers remain follow-up work. The unrelated `triage.test` PROMPT.md retry failure was reproduced on baseline HEAD.
