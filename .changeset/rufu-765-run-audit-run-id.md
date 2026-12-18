---
"@runfusion/fusion": patch
---

summary: Run-audit inserts now repair missing run ids at the SQL boundary; one bad row no longer kills its batch.
category: fix
dev: Reuses the RUFU-969 exported sentinels ("unattributed", "domain-unspecified") at both audit inserts in data-layer.ts so no third sentinel convention exists; narrows both bounded emit seams to a full RunAuditEventInput (loose union arm and casts removed, @ts-expect-error directive guards added); the static insert-site ratchet refuses a fourth unguarded insert.