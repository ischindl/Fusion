---
"@runfusion/fusion": patch
---

summary: Fix duplicate project entries in the Project Dashboard and header selector when a remote node mirrors the registry.
category: fix
dev: GET /api/projects/across-nodes dedupes by project id (local row wins) and folds each remote report's availability into the survivor's nodeMappings, so node chips and the All Nodes filter keep matching.