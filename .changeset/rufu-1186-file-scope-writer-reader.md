---
"@runfusion/fusion": patch
---

summary: Route the review-remediation File Scope writer through the shared section reader and dedupe harvest.
category: fix
dev: widenPromptFileScopeContent now delegates section boundaries to locateFileScopeSection and the already-declared set to extractFileScopeTokens (the pair widenPromptFileScope and fn_task_file_scope_add already use), so a new bullet lands inside the section even behind one-hash headings and an annotation token no longer masks a missing path.