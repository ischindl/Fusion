---
"@runfusion/fusion": patch
---

summary: Keep `fn serve` alive when its first fallback project is paused or refused.
category: fix
dev: The fallback arm now walks the bootable project list and returns the first engine that accepts, instead of offering one project and treating its refusal as fatal. Measured 2026-12-10: a paused project was selected, `ensureEngine` refused it, and the host exited 1 while a servable project existed further down the list.
