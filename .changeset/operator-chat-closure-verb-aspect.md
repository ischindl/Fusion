---
"@runfusion/fusion": patch
---

summary: A closure order typed in Slovak imperfective ("pozatváraj ich") is now recognized as an authorization verb.
category: fix
dev: `OPERATOR_CHAT_CLOSURE_VERB_STEMS` gains the imperfective stems `zatvar`/`zavier`, and `carriesClosureVerb` folds Latin diacritics before the substring test so one ascii stem serves both spellings. The naming, session-binding, human-role and seven-day arms are unchanged, so an order that names no card still refuses.
