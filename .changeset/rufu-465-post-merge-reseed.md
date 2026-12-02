---
"@runfusion/fusion": patch
---

summary: A landed card whose post-merge verification never reported is now named instead of waiting silently.
category: fix
dev: New report-only self-healing sweep `reconcile-unreported-post-merge-gate` (startup + maintenance batch 1) emits `task:post-merge-gate-unreported` for a LANDED card (`mergeDetails.mergeConfirmed`) whose required post-merge gate has no report at all — core's `missing` or `pending` — and never for a gate that already answered; it ignores `task.status` beyond that, so a terminalized card still counts. The off-gate post-merge reseed shape (a stale `kind:task` continuation on the merge node) is pinned by regression tests against the shipped claim-liveness authority, and the seed's own retirement of that occupant is pinned against the real unique active-continuation index; no seed option was added, and RUFU-610's on-gate reclaim, its 2-hour floor and its drift guard are unchanged.
