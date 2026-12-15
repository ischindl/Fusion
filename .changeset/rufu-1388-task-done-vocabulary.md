---
"@runfusion/fusion": patch
---

summary: fn_task_done vocabulary refusals now name the admissible values instead of a valueless schema error.
category: fix
dev: outcome and obstacle moved from Type.Union of Type.Literal arms (anyOf/const shape whose third-party rejection names no value) to Type.String with the admissible set in the description plus a fail-closed guard at the top of execute; a structural ratchet test refuses any future anyOf/const/enum node in the declared parameter schema.