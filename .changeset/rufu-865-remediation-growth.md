---
"@runfusion/fusion": patch
---

summary: Repeat fix cards now name the card and round they fix instead of stacking old text.
category: fix
dev: Generated fix features and review-remediation step names compose through one shared module
  (`packages/core/src/tasks/remediation-composition.ts`): the title is `Fix #<round> of <source id>:
  <headline>` with inherited markers stripped, the description carries this round's delta plus a pointer
  to the predecessor and the constant root brief, and a code-owned horizon (8,000 chars per round delta,
  20,000 per generated brief) announces any clipping in the brief itself plus one `warning` mission event
  (`code: "remediation-detail-truncated"`). Planner-authored `PROMPT.md`, task documents and operator
  descriptions are unchanged.
