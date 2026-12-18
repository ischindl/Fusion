---
"@runfusion/fusion": patch
---

summary: Keep on a flagged duplicate now returns the card to planning instead of looking already-planned.
category: fix
dev: The dashboard Keep route and triage/self-healing now share one marker-clear builder (buildMarkerClearedReplanTaskPatch) in @fusion/core; the pure duplicate marker-clear contract moved from packages/engine/src/duplicate-marker-clear.ts to packages/core/src/duplicates/duplicate-marker-clear.ts and the engine-dependent closure application moved to packages/engine/src/duplicate-closure.ts.