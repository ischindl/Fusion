---
"@runfusion/fusion": patch
---

summary: Malformed workflow or repository JSON now holds the card with a named reason instead of crashing the review lane.
category: fix
dev: Every JSON-fed string list (`readonlyMcpServers`, `repositoryScope.repositories`, `sourceMetadata.fileScope`) is parsed through `parseTrimmedStringList`, which returns the trimmed strings plus a count of entries it could not use. Silent dropping is deliberately not offered: a shrunk read-only allowlist or declared scope is an invisible capability change, and a swallowed throw would mint approvals over empty review input. The graph node and the built-in review step refuse before a reviewer session or a review-input fingerprint exists and publish `workflow-metadata-invalid:<field>:<count>`; `handleGraphFailure` and the Plan Review lane hold the card for operator repair with no plan replan and no `graphResumeRetryCount` burn; workspace merge readiness folds the count into the operator-repair refusal it already returned; prompt-derived no-commit eligibility and the remediation scope guard fail closed; workspace zero-acquire keeps declining the commit-free classification. An empty or whitespace-only review spec keeps its existing refusal unchanged.
