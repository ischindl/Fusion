---
"@runfusion/fusion": patch
---

summary: Board startup no longer queues behind schema bookkeeping; steady-state boots acquire zero advisory locks.
category: fix
dev: Boot schema pass lock-scope invariant (RUFU-1324): the lock-free probe pass runs every deciding read; the cluster-wide advisory pair is entered only when a gap is proven; the pending set is re-derived under the lock. Partitions ownership sweep batched into one UNION ALL statement; ownership gap scan uses pg_attribute instead of information_schema.columns. The startup schema-phase log line names the disposition (acquired/joined/nothing-to-do) and a locked pass holding the pair beyond 10 s logs one warn with the phase label. Refuting tests: schema-pass-lock-scope.pg.test.ts, schema-pass-boot-fanout.test.ts. Pre-existing verify:fast lifecycle-column census finding in packages/engine/src/self-healing/assigned-agent-lane-down.ts is unrelated to this change and left for its own card.
