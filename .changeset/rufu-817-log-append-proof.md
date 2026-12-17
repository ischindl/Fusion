---
"@runfusion/fusion": patch
---

summary: fn task log proves its write landed: an unproven append errors non-zero instead of printing success.
category: fix
dev: logEntryImpl now verifies the hydrated History view for the exact appended entry (timestamp+action, never the truncated outcome) and rejects with the not-persisted wording plus one bounded task:log-append-not-persisted audit row; the CLI re-proves from the returned Task before printing and adds a History count line. No automatic retry - a refused append could be duplicated by one.