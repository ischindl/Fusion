---
"@runfusion/fusion": patch
---

summary: Identity Snapshot reports each instruction-family object's own size and ceiling, not one combined number.
category: fix
dev: The Identity Snapshot field vocabulary changed - the merged "- instructions: loaded (N chars)" line is gone; instructionsText, instructionsFile, performanceFeedback, and soul each render their own measured length, ceiling, and hash, with a real trim disclosed (rendered/source/overflow) on the same line and non-measured states (unset/empty/absent/rejected/unreadable) never rendering a count. Heartbeat prompt pins that matched the old lines may need updating. No ceiling changed and no write-path behaviour changed.
