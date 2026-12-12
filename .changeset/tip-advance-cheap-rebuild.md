---
"@runfusion/fusion": patch
---

summary: A merge whose base moved is re-applied with git, not a full rebuild, when the trunk missed the card's files.
category: performance
dev: RUFU-1403. The tip-advance carry now keeps a durable prior-pair (the tip + candidate it dropped). When the upstream delta overlaps none of the candidate's files, the rebuild cherry-picks the candidate onto the new tip, proves fidelity by patch-id identity, reuses the retained clean room (skipping the dependency install when no manifest or lockfile changed), and names every skip decision in one `merge:ai-cheap-rebuild` audit row plus a History line. The rebuild ceiling counts cheap rebuilds unchanged.