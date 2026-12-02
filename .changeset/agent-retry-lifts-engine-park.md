---
"@runfusion/fusion": patch
---

summary: A chat/agent Retry now releases an engine exhaustion park instead of leaving the card parked.
category: fix
dev: The `agent-tools.ts` retry surface wrote only `{status:null,error:null}`, so a card parked `stuck-loop-exhausted-manual-intervention-required` stayed `paused` with `stuck_kill_count` spent — and because that surface admits only `failed`/`stuck-killed`, clearing the status consumed the only state that made the card reachable. It now composes `buildAutoPauseClearPatch` (allow-listed engine parks only; `userPaused` is checked first and never lifted) with `buildManualRetryResetPatch` and passes `parkOnHold: false`, matching the CLI, extension, and dashboard surfaces.
