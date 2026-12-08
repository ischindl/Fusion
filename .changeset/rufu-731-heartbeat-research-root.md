---
"@runfusion/fusion": patch
---

summary: Heartbeat research tools and preflight require an explicit project root; a missing root is refused, never inherited.
category: fix
dev: Heartbeat research tools and the heartbeat idle-preflight session require an explicit project root; a missing or blank root now fails by name HEARTBEAT_ROOT_MISSING instead of inheriting the process working directory (RUFU-731).