---
"@runfusion/fusion": patch
---

summary: The dashboard bearer token can no longer reach a log file, and a blocking check keeps it out of new print sites.
category: security
dev: One sink rule (raw only at an interactive terminal) now covers the dev tunnel banner, the TUI launch URL and the 5xx API error boundary, which logs a query-free route instead of the request URL because `?fn_token=` is an authentication channel. `redactBearerTokenMaterial` / `redactBearerTokenArgs` scrub the credential from the message and the variadic context of every core and engine logger, and `scripts/check-bearer-token-sink.mjs` (registered in `pretest`, `pretest:full` and `test:gate:static`) refuses new call sites that interpolate it. `fn daemon --token-only` still prints the stored value for explicit operator retrieval.
