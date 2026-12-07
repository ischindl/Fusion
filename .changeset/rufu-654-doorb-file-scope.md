---
"@runfusion/fusion": patch
---

summary: Completion claims check cited paths against the card's File Scope; read-only mentions no longer wedge cards.
category: fix
dev: `packages/engine/src/merge/completion-claim-evidence-guard.ts` anchors its path arm to the card's `## File Scope` (store `parseFileScopeFromPrompt` seam). Non-scope path citations are counted (`pathOutsideDeclaredScopeCount`), not refused; the SHA arm, the corroboration ladder, and the fail-closed default (empty/absent scope or `scopeOverride`) are unchanged.