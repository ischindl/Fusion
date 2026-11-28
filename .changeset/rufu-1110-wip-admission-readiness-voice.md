---
"@runfusion/fusion": patch
---

summary: A card held out of work-in-progress now says whether a slot or its own plan is what refuses it.
category: fix
dev: The WIP-admission episode records the readiness arm (closed vocabulary) and the refusal class is derived
from the gate code, so cards already parked classify correctly on the next render. Readiness refusals now write
a History line and a planning-worded stall chip that never quote pool occupancy; the announcement dedupe key
carries gate+arm while the episode signature stays unchanged, so no cadence constant, release authority, or
lifecycle move is affected. The readiness sentence table is exported from the gate barrel as well as the full
barrel (the engine-core merge-gate lane aliases `@fusion/core` to it), and a core test now pins that parity.
