---
"@runfusion/fusion": minor
---

summary: `fn daemon --rotate-token` replaces the dashboard bearer credential with a fresh one from one command.
category: feature
dev: First caller of `DaemonTokenManager.rotateToken()`; it mints rather than throwing when nothing is stored, prints the new value under the sink rule (raw only at a TTY), and exits before any server starts. A running server keeps accepting the old value until restarted, and hub node records that store the rotated machine's key as `apiKey` 401 until re-supplied with `fn node connect` / `fn node update`. See docs/secrets.md -> Dashboard bearer token.
