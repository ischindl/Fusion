---
"@runfusion/fusion": minor
---

summary: Add an audit-only charter so advise-only agents are never auto-assigned implementation cards.
category: feature
dev: New machine-readable `runtimeConfig.auditOnly` boolean, read at every automatic owner-selection site
(creation-time intake pool, backlog/heartbeat auto-claim, workflow role pool, rehome bind). Explicit human
routing is unchanged and still reaches a charter lane; only `assignmentPolicy: "none"` remains a hard floor.
Set it from Agent detail -> Settings -> Heartbeat Settings. No schema change; agents without the key behave
byte-identically.
