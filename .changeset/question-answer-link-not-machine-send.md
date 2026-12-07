---
"@runfusion/fusion": patch
---

summary: An order typed while a question card was open is no longer refused as a machine send.
category: fix
dev: `metadata.questionAnswer` is a LINK key the transport stamps on any user send made with a pending question, not an origin stamp. The closure classifier now refuses only the card-composed body (which carries the `> Q: ` question echo and may quote an agent-authored option label, RUFU-1270) and accepts the operator's own typed sentence. The composed echo prefix is exported as `QUESTION_ANSWER_ECHO_PREFIX` and pinned from the client's `formatQuestionAnswer` by `question-answer-echo-prefix.test.ts`.
