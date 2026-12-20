---
"@runfusion/fusion": patch
---

summary: Cards stuck behind a stopped agent now say so, instead of reading as a full work-in-progress column.
category: fix
dev: New stall code `assigned-agent-lane-down` plus run-audit event `task:assigned-agent-lane-down`. No agent is ever unpaused, reset, or reassigned automatically — the card names its owner's recorded pause reason and points at the Agents panel. The board feed carries the episode so the chip renders on every board surface, and a column move clears it so the next sweep pass re-proves it.
