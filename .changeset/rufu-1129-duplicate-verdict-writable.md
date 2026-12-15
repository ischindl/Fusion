---
"@runfusion/fusion": patch
---

summary: A one-line DUPLICATE verdict now records as a card's whole plan, and its title keeps the canonical id.
category: fix
dev: The authoritative `PROMPT.md` write guard (`assertNoAuthoritativePromptShrink`) exempts an exact `DUPLICATE: <ID>` marker replacing the engine-authored intake bootstrap stub — evaluated after `isMaterialPromptShrink` would refuse, proven byte-for-byte via `isBootstrapPromptStub`/`buildBootstrapPrompt` against the row's own pre-update identity, so a marker replacing an accepted spec still fails with `PROMPT_SHRINK_REJECTED:`. No new `promptShrinkAuthorized` producer and no new `updates` field. Title side: `normalizeTitleForTaskId` treats a title that IS the exact marker grammar as non-drift (parser-decided, exemption in both `hasTitleIdDrift` and `removedTaskIdTokens`), and clears marker-shaped residue (e.g. a stray period or second id after `DUPLICATE:`) to no title through the existing null-residue path instead of persisting a toothless `DUPLICATE` look-alike. `parseExplicitDuplicateMarker` and the single-line grammar are byte-identical.
