---
"@runfusion/fusion": minor
---

summary: Every fn task write names the board database it resolved to and refuses silent writes to a foreign board.
category: feature
dev: New stderr Board: line on every board write (from the booted backend, not a fresh resolveBackend()); embedded foreign-tree pre-flight refuses with both board names, the disagreeing ids, the EnvironmentFile remedy, and the FUSION_ALLOW_FOREIGN_BOARD_TREE=1 override (--yes stays inert); minted-mirror collision assert at all card-minting seams; core writeTaskJsonFileImpl refuses a foreign body in another card's folder (MIRROR-AUTHORITY-REFUSAL) and announces-then-converges id-matched createdAt disagreement (MIRROR-AUTHORITY-DISAGREEMENT).