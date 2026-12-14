---
"@runfusion/fusion": patch
---

summary: Over-length changeset summaries are now refused on the card that writes them, not on main.
category: fix
dev: Merge verification composes `node scripts/check-changeset-format.mjs --files <paths>` (delta mode) via `deriveChangedChangesetFiles` and `composeChangesetGuardSegment` in `merger-workspace-test-commands.ts`; the failure output carries the `check:changeset-format` wedge token. Legacy freeform warning semantics unchanged.