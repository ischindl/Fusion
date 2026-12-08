---
"@runfusion/fusion": patch
---

summary: Fix `fn task reconcile` refusal naming a bypass door that does not exist; it now names the reachable operator surfaces.
category: fix
dev: The refusal sentence quoted `fn task bypass-review <id>`, but no such CLI subcommand exists. The remedy now mirrors core's `describeCompleteColumnGateFindings` wording (`fn_task_bypass_review` tool, or the card Review menu / `POST /tasks/<id>/bypass-review`), and `docs/cli-reference.md` was updated to match.
