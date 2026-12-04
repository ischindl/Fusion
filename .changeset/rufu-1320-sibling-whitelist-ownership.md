---
"@runfusion/fusion": patch
---

summary: Spec checker now refuses plans citing a nonexistent card's task folder.
category: fix
dev: The sibling PROMPT.md/task.json/attachments exemption in detectDanglingTaskDocReferences applies only to the citing card's own folder; foreign paths are checked for existence. Plans gating a step on an absent card are refused before approval.
