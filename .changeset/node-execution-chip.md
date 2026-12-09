---
"@runfusion/fusion": minor
---

summary: Board cards show which remote node executes a delegated task (node name + live status chip).
category: feature
dev: New NodeRegistryContext pushes the node registry snapshot from App to card surfaces; TaskCard resolves task.nodeId against it. Local-type and unresolvable node ids render no chip.
