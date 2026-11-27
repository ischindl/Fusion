---
"@runfusion/fusion": patch
---

summary: Automatic recovery no longer pulls an approved card out of its review lane.
category: fix
dev: Every executor rebound move now goes through `moveTaskToReboundLane`, which refuses a destination
lifecycle containment forbids from the card's live lane (review/merge may step back to the work lane,
the work lane to the hold lane, nothing further) and keeps the card with its delivery owner, writing one
deduplicated History line. The merge boundary no longer relocates a card standing in a hold-trait lane;
it defers that merge retry as the non-terminal `ready-lane-merge-retry` outcome instead of parking
`AUTO_MERGE_RETRY_FAILED`. Both read column traits, never column-name literals, so renamed boards are
governed identically.
