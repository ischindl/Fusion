---
"@runfusion/fusion": minor
---

summary: Turning on the Stash scope keeps the project's pre-scope memory readable: reads ask both stores.
category: feature
dev: Adds project setting `stashLegacyPersonalReadLane` (active by default; set to `false` to retire the
  second read lane once scoped rows answer their own questions). Writes always carry `X-Stash-Scope`, and a
  scope `403` remains terminal — the personal lane is never asked after a scope refusal.
