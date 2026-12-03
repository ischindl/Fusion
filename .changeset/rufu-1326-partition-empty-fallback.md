---
"@runfusion/fusion": patch
---

summary: Projects that already finished partition migration no longer queue on the boot lock and lose their engine to a race.
category: fix
dev: `rekeyFallbackProjectPartition` measures partition ownership before requesting `fusion:sqlite-migration-state` and skips when the fallback holds zero rows; the post-failure binding is now `decidePartitionDegradedBinding` (measured ownership, not error class) and the refusal names `cause:` and `fallback rows:` enums instead of raw store text.
