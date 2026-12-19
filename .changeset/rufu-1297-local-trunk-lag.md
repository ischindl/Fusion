---
"@runfusion/fusion": patch
---

summary: Lane-leg lag is measured against the local trunk ref only, never a stale remote-tracking pointer.
category: fix
dev: `resolveLocalTrunkRef()` in `packages/engine/src/worktree/lane-legs.ts` now derives every candidate to a `refs/heads/` ref; a recorded remote-tracking base can no longer zero a behind-count. `LaneLegRecord` gains an additive `trunkRef` field naming the ref measured against.
