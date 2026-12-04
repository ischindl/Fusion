---
"@runfusion/fusion": patch
---

summary: Mis-categorised completion recommendations now get a fixable refusal instead of ending the task session.
category: fix
dev: `fn_task_done` no longer const-gates `recommendations[].category` in its parameter schema. A `Type.Union` of literals rejects at the schema layer with "must be equal to constant", which names no admissible value, so an agent could not self-correct and the session ended without a disposition. `category` is now a plain string in the schema and the single refusal authority is `validateCompletionRecommendations`, whose message names all four values (improvement, feature, bug, other); both prompt branches now enumerate them too. Unknown categories still cannot persist — the store write takes only the validated array.
