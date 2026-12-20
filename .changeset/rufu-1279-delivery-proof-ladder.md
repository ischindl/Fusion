---
"@runfusion/fusion": patch
---

summary: A card closed as delivered outside the workflow must now name the proof that delivered it.
category: fix
dev: Closure gains a three-tier delivery proof (own-commit-contained, attributed-trunk-commit, content-probe) and refuses with `delivery-proof-branch-tautology` when only branch containment was true. `fn task close-outside` and `fn_task_close_external` gain `--delivery-probe` / `deliveryProbe`; the CLI flag takes repeatable specs `path:<p>`, `literal:<text>`, `doc:<key>`.
