---
"@runfusion/fusion": minor
---

summary: Task reads now name the owning agent or lane, and re-binding an owned or unreadable card says who holds it.
category: feature
dev: `deriveTaskOwnership` in `@fusion/core` answers agent-assigned / checkout-lease / lane-held / unassigned / unknown with a `unknownReason` (partial-projection, enrichment-unavailable, lane-read-unavailable, terminal-lane). Row-fields-only surfaces answer `owner:unknown` instead of `owner:none` where a live hold cannot be ruled out (gap rule); finished lanes answer `unknown` (`terminal-lane`). `fn_task_show` on every surface takes the same single-card enrichment read. `fn_task_assign`, `fn task update agentId=`, `fn_delegate_task`, and `fn_task_create(agentId=)` refuse re-binds of held OR unknown cards with every holder named unless `takeOwnership: true`; the duplicate-canonical routing evaluates both durable ownership sources independently.
