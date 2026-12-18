---
"@runfusion/fusion": patch
---

summary: Abandoned board writes now report whether the mutation landed instead of a retry hint that could mint duplicates.
category: fix
dev: wrapExtensionToolExecute classifies its own watchdog expiry by identity; mutating tools route store failures through the write-typed seam; bin.ts sees ProjectPartitionRekeyError through a bounded cause walk. No budget values changed.