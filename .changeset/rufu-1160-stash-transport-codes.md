---
"@runfusion/fusion": patch
---

summary: A refused Stash memory read now says whether the server was too slow or never answered at all.
category: fix
dev: `memory:stash-read-refused` gains the closed codes `timeout` (this transport's own 10s bound expired, marked structurally by `StashRequestTimeoutError` or a code in `STASH_TRANSPORT_TIMEOUT_ERROR_CODES`) and `no-connection` (a code present in `STASH_TRANSPORT_CONNECTION_ERROR_CODES`). `unreachable` is retained for historical rows and now means only "failed below the status layer, cause not attributable" - it is never produced from an absence of evidence. A data lane whose 2xx carried no usable result list records `malformed` (matching the semantic lane) instead of a transport code, never `no-match`. Read behavior is unchanged: a refused read still resolves to empty and never throws.
