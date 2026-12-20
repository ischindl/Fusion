---
"@runfusion/fusion": minor
---

summary: Add fn db neutralize-run-ids — the operator door for the historical over-cap run_id backfill.
category: feature
dev: Exposes `store.neutralizeOverlongRunAuditRunIds({ windowMs: null })` as `fn db neutralize-run-ids`, confirmation-gated by `--yes`, count-only output, project-scoped, re-runnable until the population reports drained. The production caller set of the seam is closed by a core ratchet to the windowed self-healing probe plus this command; `docs/run-audit.md` and `docs/cli-reference.md` now name the door instead of the previous unnamed "is invoked" claim.
