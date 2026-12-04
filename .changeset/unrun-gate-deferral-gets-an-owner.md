---
"@runfusion/fusion": patch
---

summary: A card waiting on a merge gate that never ran now parks as failed and alerts instead of waiting silently forever.
category: fix
dev: The merge door escalates its unrun-gate deferral to a recoverable `CONTINUATION_BUDGET_EXHAUSTED` park once the seed lane's continuation-hold ledger is spent; no new run-audit event - `task:merge-unrun-pre-merge-gate-rerouted` and the existing park-repair pair carry the episode.
