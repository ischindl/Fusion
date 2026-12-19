---
"@runfusion/fusion": patch
---

summary: Stop duplicate engine lanes when a running process loses its database claim; records engine:database-claim-lost.
category: fix
dev: Adds the evaluateDatabaseEngineClaimRenewal verdict ladder and emits the engine:database-claim-lost audit row through the CLI guard's bounded seam, with uniform dashboard, serve, and daemon teardown on a proven foreign owner.
