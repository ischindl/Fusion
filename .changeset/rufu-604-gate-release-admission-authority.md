---
"@runfusion/fusion": patch
---

summary: A card its own merge lane refused now names the refusing gate, the reason, and the fix on the card.
category: fix
dev: The merge-blocker sentence keeps its canonical tail (`task has a pre-merge approval recorded against different content`) as the classifiable suffix; the gate id, reason code and remedy are prepended. A gate whose approval the merge door refuses is no longer treated as released by resume placement, so a re-entry can no longer close as succeeded without a reviewer having run. The refusal is durable on the card as `sourceMetadata.mergeLaneDecline`, with a closed code set (`gate-not-approved`, `stale-content`, `history-diverged`, `unprovable-content`, `waiver-unverified`, `revision-budget-zero-or-invalid`, `revision-budget-exhausted`, `reroute-declined`), and reads back on three surfaces: the stall chip and Task Detail banner (`stallReason.mergeLaneDecline`) and a `Merge decline:` line in `fn task show`. A re-seed the recovery sweep refused is recorded the same way, so a review item that closes `succeeded` with no reviewer behind it contradicts a record the operator can see.
