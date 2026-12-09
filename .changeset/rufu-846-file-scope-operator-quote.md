---
"@runfusion/fusion": patch
---

summary: Plans quoting an operator request that contains a "File Scope" heading now publish normally instead of being refused.
category: fix
dev: A `## File Scope` heading (and any section heading) inside the verbatim Original Description region is now skipped by the shared File Scope locator and by the one-generation publication gate, the same way fenced code blocks already are. The skip is proof-gated: marker-bounded regions or unmarked bodies that provably match the stored operator text; an unprovable region masks nothing and keeps the previous verdicts. Consumers updated: validateFileScopeInPromptContent, sanitizeFileScopeInPromptContent, extractEffectiveWriteScopeFromPrompt, inspectPromptDocument/assertPromptDocumentPublishable (new optional originalDescription), the store read seam, triage's deterministic validator (one shared body-resolution helper), fn_task_file_scope_add, and the frontend-UX policy heading scan. canonicalizePlan/spec-lock fingerprints are unchanged.