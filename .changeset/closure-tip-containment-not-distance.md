---
"@runfusion/fusion": patch
---

summary: A card whose branch tip is already on the integration branch closes instead of being refused as "not landed".
category: fix
dev: The closure checkout leg refused on `git rev-list --count <recorded base>..HEAD`, a distance from the base the card recorded at creation, which is nonzero for any card that committed — even when every commit sits on the integration branch. The leg now also proves containment of `HEAD` in the deployment's own trunk ref (the main checkout's `symbolic-ref HEAD`, never a remote this host does not publish to) and a proven-contained tip is decided by uncommitted dirt instead. Measured on RUFU-1336: tip `21a27b099f` on `main`, `rev-list main..fusion/rufu-1336` = 0, closure refused.
