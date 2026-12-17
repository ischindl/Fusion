---
"@runfusion/fusion": minor
---

summary: A stale CLI bundle now says so at entry: one stderr line names both commits and the pnpm build remedy.
category: feature
dev: Every packages/cli bundle carries a fusion-build-stamp comment (source commit plus build instant) composed by scripts/lib/build-source-stamp.mjs through the tsup banner; packages/cli/bin.mjs re-proves it against the checkout's live HEAD with exactly one bounded git read via the published packages/cli/launcher-build-stamp.mjs. Unknown is silence: no marker, no .git, git failure or timeout, or sourceCommit=null never print, and --version/-v/--help/-h skip the probe entirely. The build planner gains the stamp-missing skip reason for @runfusion/fusion so an un-stamped bundle is never treated as current. verify:build-output (RUFU-565/RUFU-1174) claims are unchanged; this layer answers a different question.