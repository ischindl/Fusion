---
"@runfusion/fusion": minor
---

summary: Terminal comments now reach the planner: fn task comment/steer default to the canonical operator identity.
category: feature
dev: New core predicate isOperatorCommentAuthor/OPERATOR_COMMENT_AUTHOR is the single authority for "is this an operator comment"; every reader (planning prompt ## User Comments section, spec-approval fingerprint, re-triage arms, delivery-confirmation filters) asks it instead of comparing the "user" literal. The CLI resolver no longer defaults the author to $USER/LOGNAME, both commands state planner inclusion separately from inbox delivery, and fn task comments labels each row's author class. Documented exceptions keep their literals: closure-ops closure-authorization variant, taskCommentAuthorType routing vocabulary, reset-lifecycle document authorship, and the RUFU-920 agent-arm guard.
