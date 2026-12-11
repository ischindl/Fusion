---
"@runfusion/fusion": patch
---

summary: Stale "generating" chat flags in paused projects are now swept at store open and project pause.
category: fix
dev: The RUFU-144 sweep body moved into one shared core module (`packages/core/src/chat/reconcile-stale-in-flight-generations.ts`) consumed by three trigger points: the existing engine SelfHealingManager sweep (unchanged, still the only auto-continue authority), a store-open pass in `TaskStore.init` (full host-path boots only; RUFU-275 light-boot opens and PG-less stores are skipped), and a best-effort pass in `ProjectEngineManager.pauseProject` before `engine.stop()`. Engine-free passes never auto-continue but do materialize evidence-bearing checkpoints into the interrupted + Retry assistant row.