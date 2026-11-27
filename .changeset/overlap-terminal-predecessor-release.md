---
"@runfusion/fusion": patch
---

summary: A card waiting on a finished blocker that recorded no evidence is released once its own checkout is current.
category: fix
dev: The overlap resume gate now distinguishes a terminal predecessor (`done`/`archived`, no `mergeDetails`) from an unknown delivery and proves checkout freshness from the local trunk ref; a blocker that still lives, a trunk the checkout has not caught up with, or an unresolvable trunk ref keep the previous refusal unchanged.
