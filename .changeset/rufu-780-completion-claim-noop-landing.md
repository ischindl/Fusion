---
"@runfusion/fusion": patch
---

summary: A card whose merge was a proven no-op is no longer refused at finalize for the paths its summary named.
category: fix
dev: Door B of the completion-claim evidence guard gained a fifth rung, gated on `hasProvenNoOpLanding` (`mergeDetails.noOpMerge` with `mergeConfirmed`, read off the task row). A no-op landing records neither `commitSha` nor `landedFiles`, so rung 4 had no proof entries and every cited path refused forever; the citation is now corroborated against the integration ref's tracked tree (`ls-tree -r --name-only`, asked lazily once per finalize). New non-blocking codes `path-landed-via-ref-suffix` and `path-unmatched-on-noop-landing`. A landing that git did not prove to be a no-op still refuses with `path-not-on-integration-ref`, and a fabricated SHA still refuses under every landing shape. Citation tokens also shed markdown emphasis and inline-code markers, and a token carrying a quote or a comma is no longer read as a path.
