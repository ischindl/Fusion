---
"@runfusion/fusion": patch
---

summary: Memory recall keeps a slot for a Stash result instead of letting the durable-file notes fill the whole page.
category: fix
dev: `mergeMemoryFileLayerHits` now reserves one slot for the remote lane (RUFU-1337), mirroring the existing durable-file reservation. The two reservations are mutually exclusive by construction, so a page that already carries a row from either lane is untouched, and `limit: 1` reserves nothing in either direction.
