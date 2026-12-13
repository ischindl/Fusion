---
"@runfusion/fusion": patch
---

summary: Stop planning and dispatch stalling behind stuck engine pumps; a stuck pass now releases itself and names its step.
category: fix
dev: The four in-flight pump markers (triage poll, scheduler pass, merge-queue drain, continuation drain) are generation-owned single-flight claims (`util/single-flight-guard.ts`); a superseded pass loses write authority through a fence, a bounded pass deadline (`util/pump-deadline.ts`) pre-empts the watchdog fuse, and the shared admission coordinator bounds its cross-lane drain wait instead of awaiting another lane's drain body forever. Watchdogs remain as last resorts and now decide on progress staleness.
