---
"@runfusion/fusion": minor
---

summary: Dashboard crash loops are now recorded and diagnosable, with opt-in child recycling to bound long-lived processes.
category: feature
dev: Adds the dashboardRecycle project setting (production opt-in via the FUSION_DASHBOARD_RECYCLE env, default off) and the dashboard:child-exit run-audit event (prose outside the curated catalogue); /api/health gains a bounded crashes field and additive snapshotStale/snapshotAgeMs keys; /metrics gains conditional host-pressure series. See docs/solutions/performance/dashboard-heap-growth-runbook.md.