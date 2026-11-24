---
"@runfusion/fusion": patch
---

summary: A card waiting to enter work now says which rule held it back and who holds it.
category: fix
dev: `sourceMetadata.wipAdmissionStall` gains an optional `gate` field drawn from the closed `TASK_WIP_REFUSAL_GATES` vocabulary, plus the `reservation-gate-refused` stall code at specificity rank 3. `poolId`/`occupants`/`limit` are now recorded only under core's `wipAdmissionCountsAreOwn`, so a refusal by a gate that never consulted a capacity pool records no counts and no pool identity. `deriveWipAdmissionStall` no longer suppresses on `status: "queued"` — the escalation floor still bounds what an aged episode may claim. The episode signature token is deliberately unchanged, so no in-flight wait loses its `firstAt`.
