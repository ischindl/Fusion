---
"@runfusion/fusion": patch
---

summary: Capped chat memory now shows the newest inline entries and announces what was left out.
category: fix
dev: The memoryCapChars bounded-index branch's inline slice keeps the newest bytes of the newest-kept window with a leading ellipsis and its own byte-figure omission notice; the inline share floor is derived (MIN_KEPT_INLINE_BYTES 256 + notice ceiling 320 + overhead 4 = 580) and the kept budget subtracts the ceiling, so the block bound, the notice, and a non-empty slice hold at every cap.