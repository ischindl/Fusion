---
"@runfusion/fusion": patch
---

summary: A card whose work already landed is no longer flipped back to "failed" when a merge re-reads its deleted task branch.
category: fix
dev: Branch presence is probed with `show-ref` before the branch name is passed to `git rev-parse --verify`, and the merge pump's non-conflict failure arm now consults `readLandedRefVanishedVerdict` (complete-role column + proven-absent branch + structural attribution on the integration branch) before writing the verdict. Withheld verdicts record one history line and one `merge:landed-ref-verdict-withheld` run-audit row; `not-landed` and `unknown` reproduce the previous write unchanged. Rows the defect already wrote are reported by `fn task stale-verdict-census` and cleared only by an operator Retry.
