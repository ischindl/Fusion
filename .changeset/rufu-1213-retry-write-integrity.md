---
"@runfusion/fusion": patch
---

summary: Fix fn task retry corrupting review cards: reset now runs before the move, failed moves are narrated honestly.
category: fix
dev: Every retry surface (CLI, extension, dashboard, chat) now writes refusal checks -> fenced reset -> moveTask -> logEntry; a move failure after the committed reset narrates the partial application through a deduped History line. Every move that wipes gate evidence (any move source) now leaves a History line naming the wipe, the move source, and whether the branch/worktree references were discarded.
