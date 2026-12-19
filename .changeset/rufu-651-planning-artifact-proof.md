---
"@runfusion/fusion": patch
---

summary: Planning nodes now refuse to certify a card whose specification is missing or still the starter text.
category: fix
dev: The graph planning seam reads PROMPT.md through the injected artifact reader and returns the typed required-artifact-missing / required-artifact-read-failed values instead of a blind pre-specified success; a run that cannot prove the artifact parks the card failed with a History line naming the artifact and a bounded task:required-artifact-missing audit row, with no column move. The Fast lane exemption, the six-stuck-kill cap, and the STUCK_LOOP_EXHAUSTED sentence are unchanged; triage's exhaustion park now records whether PROMPT.md was still the seed or missing/empty.
