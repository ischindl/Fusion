---
"@runfusion/fusion": minor
---

summary: Optional board-stagnation alert: one Mailbox notice per project per day when nothing advances.
category: feature
dev: Project settings `boardStagnationAlertingEnabled` (default `false`), `boardStagnationCompleteWindowHours` (24), `boardStagnationAdvanceWindowHours` (72), both clamped 1-168 with the advance window clamped up to never undercut the completion window. The `reconcile-board-stagnation` sweep (startup recovery + maintenance batch 1) evaluates an aggregate premise over durable `task:move` rows only — never `columnMovedAt` — requiring no delivery-lane entry in the completion window, no non-held lane advance in the advance window, and at least one live withheld-admission episode (core `liveWithheldAdmissionEpisode`) so an idle or empty board stays silent. Delivers through `deliverMailboxMessageOnce` directly on the key `board-stagnation:v1:<projectId>:<YYYY-MM-DD>`, bypassing every wedge authority, and records `task:board-stagnation-notice` / `task:board-stagnation-quiescent` (both outside the curated run-audit catalogue, documented as prose in `docs/run-audit.md`). Report-only: it moves no card, boosts nothing, retries nothing, and releases no lease.
