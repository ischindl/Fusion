---
"@runfusion/fusion": patch
---

summary: The expired-claim sweep now works through the backlog instead of re-reading its head forever.
category: fix
dev: `reconcile-expired-work-item-claims` rotates its examined window by a per-process cursor (`scanOffset` / `nextScanOffset`) and stops its candidate loop on an internal 60 s scan bound (`EXPIRED_CLAIM_SCAN_WALL_BOUND_MS`), reporting `stoppedAtScanBound` and the left-behind count. Measured: 51 lapsed candidates (45 with no expiry) against a per-pass proof budget of 10 taken as a fixed head window, and `reconcile-expired-work-item-claims=90355ms*` on the largest board vs 469–2737 ms on small ones.
