---
"@runfusion/fusion": patch
---

summary: A workspace card whose member checkout it cannot identify now states one named block instead of retrying forever.
category: fix
dev: Adds the shared workspace member identity seam (packages/engine/src/worktree/workspace-member-identity.ts); gitlink/HEAD drift is repaired by the drift's DIRECTION — a member purely behind its recorded gitlink is synced forward, one that is ahead, diverged, or on a named branch is reused untouched, because a card implementing inside a submodule legitimately carries commits the recorded gitlink will never name; the sync primitive refuses a rewind itself and proves its lane from task-owned roots rather than from the path it writes; worktree prune and the post-landing residue sweep aim every owning administration; a present directory no repository claims is left to the create path instead of refusing the acquisition; new run-audit events `worktree:workspace-member-blocked` (names both shas it compared; re-announcements bounded per unchanged episode) and `worktree:workspace-member-gitlink-synced` (pre/post shas) are documented as prose in docs/run-audit.md, not as catalogue rows.
