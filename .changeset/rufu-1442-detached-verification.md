---
"@runfusion/fusion": patch
---

summary: Engine now drains aged chat-queued verification requests and escalates repeated post-merge finalize refusals.
category: fix
dev: New self-healing sweep reconcile-stale-verification-requests claims aged requested/stale-running verification rows through the existing CAS (new core read listTaskVerificationRequestsByStatus) and settles them with audit events task:detached-verification-run / task:detached-verification-rejected; the finalize transient-defer arm escalates to the existing operator handoff after 6 records of one unchanged non-terminal reseed refusal signature. RUFU-1442.