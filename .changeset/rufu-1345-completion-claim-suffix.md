---
"@runfusion/fusion": patch
---

summary: A landed card is no longer stuck in review when its completion summary names a file without the package prefix.
category: fix
dev: Door B of the completion-claim evidence guard gained a fourth rung — a cited path is corroborated when exactly one entry of the landing's own proof (`mergeDetails.landedFiles`, or the recorded landed commit's file list) ends with the cited segments at a path boundary. New finding codes `path-landed-via-suffix` (non-blocking) and `path-suffix-ambiguous` (blocking, several recorded files match). A suffix matching nothing still refuses with `path-not-on-integration-ref`.
