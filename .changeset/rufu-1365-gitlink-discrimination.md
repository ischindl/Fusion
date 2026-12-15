---
"@runfusion/fusion": minor
---

summary: Live merge lane now refuses undeclared gitlink (mode 160000) entries and lands declared submodule bumps.
category: feature
dev: New pre-land refusal class `UndeclaredGitlinkError` in `enforceAiMergeSquashGates` (merge/merge-gitlink-discrimination.ts). Declared `.gitmodules` submodule bumps pass through with member reachability logged (tri-state, never a refusal input); undeclared 160000 entries refuse the candidate and reset the clean room. The legacy unreachable guard sentence in `commitOrAmendMergeWithFixes` was reworded to stop asserting "project uses no submodules" without reading anything. RUFU-1365, operator decision A.